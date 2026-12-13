import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import { piAdapter } from "../../../src/adapters/pi/adapter"
import { installHooks } from "../../../src/commands/install"

type Payload = Record<string, unknown>
type Handler = (event: Payload, ctx: object) => Promise<Payload | undefined>
const roots: string[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function extensionFixture() {
  const root = await mkdtemp(path.join(tmpdir(), "rulecast-pi-"))
  roots.push(root)
  await mkdir(path.join(root, ".pi"))
  await installHooks(root, piAdapter, "shared", 10000)
  const settings = JSON.parse(await readFile(path.join(root, ".pi/settings.json"), "utf8"))
  const installed = path.resolve(root, ".pi", settings.extensions[0])
  const file = path.join(root, ".pi/rulecast.mjs")
  await copyFile(installed, file)
  const bin = path.join(root, "node_modules/.bin")
  await mkdir(bin, { recursive: true })
  const executable = path.join(bin, "rulecast")
  const log = path.join(root, "events.jsonl")
  const response = path.join(root, "response.json")
  await writeFile(
    response,
    JSON.stringify({ context: "Check the convention", notice: "Operator only", continue: true }),
  )
  await writeFile(
    executable,
    `#!${process.execPath}
const fs = require("node:fs");
let input = "";
process.stdin.on("data", chunk => input += chunk);
process.stdin.on("end", () => {
  if (process.argv.slice(2).join(" ") !== "hook pi") process.exit(2);
  fs.appendFileSync(${JSON.stringify(log)}, input + "\\n");
  process.stdout.write(fs.readFileSync(${JSON.stringify(response)}, "utf8"));
});
`,
  )
  await chmod(executable, 0o755)
  const handlers = new Map<string, Handler>()
  const messages: Payload[] = []
  const warnings: string[] = []
  const module = await import(pathToFileURL(file).href)
  module.default({
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    sendMessage: (message: Payload) => messages.push(message),
  })
  const controller = new AbortController()
  const terminalHandlers = new Set<(data: string) => unknown>()
  const abort = vi.fn()
  const ctx = {
    cwd: root,
    sessionManager: { getSessionId: () => "test-session" },
    hasUI: true,
    ui: {
      notify: (message: string) => warnings.push(message),
      onTerminalInput: (handler: (data: string) => unknown) => {
        terminalHandlers.add(handler)
        return () => terminalHandlers.delete(handler)
      },
    },
    abort,
    signal: undefined as AbortSignal | undefined,
  }
  return {
    root,
    executable,
    messages,
    warnings,
    controller,
    abort,
    terminalInput: (data: string) => [...terminalHandlers].map((handler) => handler(data)),
    streaming: () => {
      ctx.signal = controller.signal
    },
    emit: (name: string, event: Payload = {}) => {
      const handler = handlers.get(name)
      if (!handler) throw new Error(`Missing handler: ${name}`)
      return handler({ ...event, type: name }, ctx)
    },
    reply: (value: string) => writeFile(response, value),
    events: async () =>
      (await readFile(log, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
  }
}

describe("installed Pi extension", () => {
  it("runs fresh hook processes with native lifecycle payloads and ignores injected prompts", async () => {
    const fixture = await extensionFixture()
    await fixture.emit("session_start")
    await fixture.emit("input", { source: "extension", text: "generated continuation" })
    await fixture.emit("input", { source: "interactive", text: "user request" })
    await fixture.emit("session_compact")
    const events = await fixture.events()
    expect(events.map((event) => event.event)).toEqual(["session_start", "input", "session_compact"])
    expect(events.every((event) => event.cwd === fixture.root && event.sessionId === "test-session")).toBe(true)
    expect(fixture.messages).toHaveLength(3)
    expect(fixture.messages.every((message) => message.content === "Check the convention")).toBe(true)
    expect(fixture.warnings).toHaveLength(3)
  })

  it("appends context without losing tool images, details, structured output or failure state", async () => {
    const fixture = await extensionFixture()
    const content = [
      { type: "image", mimeType: "image/png", data: "image-data" },
      { type: "text", text: "failed after writing" },
    ]
    const details = { exitCode: 1, custom: "preserved" }
    const event = {
      toolName: "bash",
      toolCallId: "call-42",
      input: { command: "write; false" },
      content,
      details,
      structuredContent: { failure: true },
      isError: true,
      usage: { custom: 1 },
    }
    await fixture.emit("tool_call", event)
    const result = await fixture.emit("tool_result", event)
    expect(result).toEqual({
      content: [...content, { type: "text", text: "Check the convention" }],
      details,
      structuredContent: event.structuredContent,
      isError: true,
      usage: event.usage,
    })
    expect((await fixture.events()).map((entry) => [entry.event, entry.toolCallId, entry.isError])).toEqual([
      ["tool_call", "call-42", true],
      ["tool_result", "call-42", true],
    ])
  })

  it("uses native draft entries for continuation and never restarts aborted or failed runs", async () => {
    const fixture = await extensionFixture()
    const entry = { type: "custom", customType: "foreign", data: { kept: true } }
    const event = { outcome: "completed", entries: [entry], context: { canContinue: true } }
    expect(await fixture.emit("agent_before_settle", event)).toEqual({
      entries: [
        entry,
        { type: "custom_message", customType: "rulecast", content: "Check the convention", display: false },
      ],
      continue: true,
    })
    await fixture.reply("{}")
    expect(await fixture.emit("agent_before_settle", event)).toEqual({})
    expect(await fixture.emit("agent_before_settle", { ...event, outcome: "aborted" })).toBeUndefined()
    expect(await fixture.emit("agent_before_settle", { ...event, outcome: "error" })).toBeUndefined()
    fixture.streaming()
    fixture.controller.abort()
    expect(await fixture.emit("agent_before_settle", event)).toBeUndefined()
    expect(await fixture.events()).toHaveLength(2)
  })

  it("ignores empty successful output and fails open visibly on malformed output without changing tool results", async () => {
    const fixture = await extensionFixture()
    const event = {
      toolName: "read",
      input: { path: "guide.md" },
      content: [{ type: "text", text: "original" }],
      isError: false,
    }
    for (const response of ["", "not json", '{"context":42}', "null"]) {
      await fixture.reply(response)
      expect(await fixture.emit("tool_result", event)).toBeUndefined()
    }
    expect(fixture.warnings).toHaveLength(3)
    expect(fixture.messages).toEqual([])
  })

  it("cancels settlement through native Escape input without a streaming signal and releases the listener", async () => {
    const fixture = await extensionFixture()
    const ready = path.join(fixture.root, "ready")
    const exited = path.join(fixture.root, "exited")
    await writeFile(
      fixture.executable,
      `#!${process.execPath}
const fs = require("node:fs");
process.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(exited)}, "terminated"); process.exit(0) });
fs.writeFileSync(${JSON.stringify(ready)}, "ready");
setInterval(() => {}, 1000);
`,
    )
    const pending = fixture.emit("agent_before_settle", {
      outcome: "completed",
      entries: [],
      context: { canContinue: true },
    })
    try {
      await vi.waitFor(async () => expect(await readFile(ready, "utf8")).toBe("ready"), { timeout: 10_000 })
      expect(fixture.terminalInput("x")).toEqual([undefined])
      expect(fixture.terminalInput("\u001b")).toEqual([undefined])
      expect(await pending).toBeUndefined()
      await vi.waitFor(async () => expect(await readFile(exited, "utf8")).toBe("terminated"), { timeout: 10_000 })
      expect(fixture.abort).toHaveBeenCalledOnce()
      expect(fixture.terminalInput("\u001b")).toEqual([])
      expect(fixture.messages).toEqual([])
      expect(fixture.warnings).toEqual([])
    } finally {
      fixture.terminalInput("\u001b")
      await pending
    }
  })

  it("also cancels an available host signal and removes settlement listeners after success", async () => {
    const fixture = await extensionFixture()
    const event = { outcome: "completed", entries: [], context: { canContinue: true } }
    await fixture.emit("agent_before_settle", event)
    expect(fixture.terminalInput("\u001b")).toEqual([])
    fixture.streaming()
    await writeFile(
      fixture.executable,
      `#!${process.execPath}
setInterval(() => {}, 1000);
`,
    )
    const pending = fixture.emit("agent_before_settle", event)
    fixture.controller.abort()
    expect(await pending).toBeUndefined()
    expect(fixture.terminalInput("\u001b")).toEqual([])
  })

  it("finds the main checkout executable from a linked worktree", async () => {
    const fixture = await extensionFixture()
    const main = path.join(fixture.root, "main")
    const gitdir = path.join(main, ".git/worktrees/linked")
    await mkdir(gitdir, { recursive: true })
    await writeFile(path.join(fixture.root, ".git"), `gitdir: ${gitdir}`)
    await writeFile(path.join(gitdir, "commondir"), "../..")
    await mkdir(path.join(main, "node_modules/.bin"), { recursive: true })
    await writeFile(path.join(main, "node_modules/.bin/rulecast"), await readFile(fixture.executable))
    await chmod(path.join(main, "node_modules/.bin/rulecast"), 0o755)
    await rm(fixture.executable)
    await fixture.emit("session_start")
    expect(await fixture.events()).toHaveLength(1)
    expect(fixture.messages).toHaveLength(1)
  })
  it("resolves PATH and standalone executables and warns when neither is available", async () => {
    const fixture = await extensionFixture()
    const standalone = path.join(fixture.root, "standalone")
    const onPath = path.join(fixture.root, "path")
    await mkdir(standalone)
    await mkdir(onPath)
    const program = await readFile(fixture.executable)
    await rm(fixture.executable)
    vi.stubEnv("PATH", onPath)
    vi.stubEnv("RULECAST_INSTALL_DIR", standalone)
    await fixture.emit("session_start")
    expect(fixture.messages).toEqual([])
    expect(fixture.warnings).toHaveLength(1)
    await writeFile(path.join(standalone, "rulecast"), program)
    await chmod(path.join(standalone, "rulecast"), 0o755)
    await fixture.emit("session_start")
    expect(fixture.messages).toHaveLength(1)
    await writeFile(path.join(onPath, "rulecast"), program)
    await chmod(path.join(onPath, "rulecast"), 0o755)
    await rm(path.join(standalone, "rulecast"))
    await fixture.emit("session_start")
    expect(fixture.messages).toHaveLength(2)
    expect(await fixture.events()).toHaveLength(2)
  })
})
