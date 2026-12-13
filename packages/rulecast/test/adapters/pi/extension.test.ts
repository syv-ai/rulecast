import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import { piAdapter } from "../../../src/adapters/pi/adapter"
import { installHooks } from "../../../src/commands/install"
import { localConfig } from "../../helpers/config"
import { createRepo } from "../../helpers/git"
import { testEnv } from "../../helpers/home"

type Payload = Record<string, unknown>
type Handler = (event: Payload, ctx: object) => Promise<Payload | undefined>
const roots: string[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function extensionFixture(existingRoot?: string) {
  const root = existingRoot ?? (await mkdtemp(path.join(tmpdir(), "rulecast-pi-")))
  roots.push(root)
  vi.stubEnv("HOME", path.join(root, "home"))
  vi.stubEnv("PI_CODING_AGENT_DIR", path.join(root, "home/pi-agent"))
  vi.stubEnv("RULECAST_INSTALL_DIR", path.join(root, "home/bin"))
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
  const handlers = new Map<string, Set<Handler>>()
  const messages: Payload[] = []
  const warnings: string[] = []
  const module = await import(pathToFileURL(file).href)
  const pi = {
    on: (name: string, handler: Handler): void => {
      const registered = handlers.get(name) ?? new Set<Handler>()
      registered.add(handler)
      handlers.set(name, registered)
    },
    sendMessage: (message: Payload) => messages.push(message),
  }
  async function loadCopy(location: string, replace = false) {
    await mkdir(path.dirname(location), { recursive: true })
    await copyFile(installed, location)
    const loaded = await import(pathToFileURL(location).href)
    if (replace) handlers.clear()
    loaded.default({ ...pi })
  }
  module.default(pi)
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
    reload: () => module.default(pi),
    loadCopy,
    replaceContext: () => {
      ctx.sessionManager = { getSessionId: () => "replacement-session" }
    },
    changeCwd: (cwd: string) => {
      ctx.cwd = cwd
    },
    headless: () => {
      ctx.hasUI = false
    },
    listenerCount: () => terminalHandlers.size,
    emit: async (name: string, event: Payload = {}) => {
      const registered = handlers.get(name)
      if (!registered) throw new Error(`Missing handler: ${name}`)
      let result: Payload | undefined
      for (const handler of [...registered]) {
        result = (await handler({ ...event, ...result, type: name }, ctx)) ?? result
      }
      return result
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
    await fixture.emit("session_start", { reason: "resume" })
    await fixture.emit("input", { source: "extension", text: "generated continuation" })
    await fixture.emit("input", { source: "interactive", text: "user request" })
    await fixture.emit("session_compact")
    const events = await fixture.events()
    expect(events.map((event) => event.event)).toEqual(["session_start", "input", "session_compact"])
    expect(events[0].reason).toBe("resume")
    expect(events.every((event) => event.cwd === fixture.root && event.sessionId === "test-session")).toBe(true)
    expect(fixture.messages).toHaveLength(3)
    expect(fixture.messages.every((message) => message.content === "Check the convention")).toBe(true)
    expect(fixture.warnings).toHaveLength(3)
  })

  it.each(["project", "personal"])(
    "shares one runtime owner when %s loads first through distinct host interfaces",
    async (first) => {
      const fixture = await extensionFixture()
      await fixture.loadCopy(
        path.join(process.env.PI_CODING_AGENT_DIR!, "extensions/rulecast.mjs"),
        first === "personal",
      )
      if (first === "personal") await fixture.loadCopy(path.join(fixture.root, ".pi/shared.mjs"))
      await fixture.emit("session_start")
      await fixture.reply('{"block":true,"reason":"Forbidden insertion"}')
      expect(
        await fixture.emit("tool_call", { toolName: "write", input: { path: "source.ts", content: "forbidden" } }),
      ).toEqual({
        block: true,
        reason: "Forbidden insertion",
      })
      await fixture.reply('{"context":"Repair this finding","continue":true}')
      const content = [{ type: "text", text: "original" }]
      expect(await fixture.emit("tool_result", { toolName: "write", content })).toMatchObject({
        content: [...content, { type: "text", text: "Repair this finding" }],
      })
      expect(
        await fixture.emit("agent_before_settle", {
          outcome: "completed",
          entries: [],
          context: { canContinue: true },
        }),
      ).toEqual({
        continue: true,
        entries: [{ type: "custom_message", customType: "rulecast", content: "Repair this finding", display: false }],
      })
      expect((await fixture.events()).map((event) => event.event)).toEqual([
        "session_start",
        "tool_call",
        "tool_result",
        "agent_before_settle",
      ])
      expect(fixture.messages).toHaveLength(1)
      expect(fixture.warnings).toHaveLength(1)
    },
  )

  it("keeps independent session managers active in the same JavaScript runtime", async () => {
    const first = await extensionFixture()
    const second = await extensionFixture()
    await first.emit("session_start")
    await second.emit("session_start")
    await first.emit("input", { source: "interactive" })
    await second.emit("input", { source: "interactive" })
    expect(first.messages).toHaveLength(2)
    expect(second.messages).toHaveLength(2)
    expect(await first.events()).toHaveLength(2)
    expect(await second.events()).toHaveLength(2)
  })

  it("discovers the project CLI from a personal module and a nested working directory", async () => {
    const fixture = await extensionFixture()
    const personal = path.join(process.env.PI_CODING_AGENT_DIR!, "extensions/rulecast.mjs")
    await fixture.loadCopy(personal, true)
    const agentBin = path.join(process.env.PI_CODING_AGENT_DIR!, "node_modules/.bin")
    await mkdir(agentBin, { recursive: true })
    await writeFile(
      path.join(agentBin, "rulecast"),
      `#!${process.execPath}\nprocess.stdout.write('{"context":"wrong agent directory"}');\n`,
    )
    await chmod(path.join(agentBin, "rulecast"), 0o755)
    const nested = path.join(fixture.root, "packages/nested")
    await mkdir(nested, { recursive: true })
    fixture.changeCwd(nested)
    await fixture.emit("session_start")
    expect(fixture.messages).toMatchObject([{ content: "Check the convention" }])
    expect((await fixture.events())[0].cwd).toBe(nested)
  })

  it("denies the entire native edit call before the host mutates any region", async () => {
    const before = "first\nsecond\n"
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([
        {
          id: "no-forbidden",
          name: "No forbidden text",
          files: "^source\\.ts$",
          detect: { regex: { pattern: "forbidden" } },
          refuse_write: true,
          message: "Forbidden insertion.",
        },
      ]),
      "source.ts": before,
    })
    const fixture = await extensionFixture(root)
    const tsx = createRequire(import.meta.url).resolve("tsx/cli")
    const cli = path.resolve("src/cli.ts")
    await writeFile(
      fixture.executable,
      `#!${process.execPath}
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ${JSON.stringify([tsx, cli])}.concat(process.argv.slice(2)), {
  stdio: "inherit", env: { ...process.env, ...${JSON.stringify(testEnv)} }
});
child.on("exit", code => process.exit(code ?? 1));
`,
    )
    const result = await fixture.emit("tool_call", {
      toolName: "edit",
      toolCallId: "batch",
      input: {
        path: "source.ts",
        edits: [
          { oldText: "first", newText: "safe" },
          { oldText: "second", newText: "forbidden" },
        ],
      },
    })
    if (!result?.block) await writeFile(path.join(root, "source.ts"), "safe\nforbidden\n")
    expect(result).toMatchObject({ block: true })
    expect(result?.reason).toContain("Forbidden insertion.")
    expect(await readFile(path.join(root, "source.ts"), "utf8")).toBe(before)
    expect(fixture.warnings).toEqual([])
  })

  it("fails open visibly on invalid block responses and never calls hooks for reads before execution", async () => {
    const fixture = await extensionFixture()
    const event = { toolName: "write", input: { path: "file", content: "text" } }
    for (const reply of ['{"block":"true","reason":"no"}', '{"block":true}', '{"block":true,"reason":4}']) {
      await fixture.reply(reply)
      expect(await fixture.emit("tool_call", event)).toBeUndefined()
    }
    expect(fixture.warnings).toHaveLength(3)
    await fixture.emit("tool_call", { toolName: "read", input: { path: "file" } })
    expect(await fixture.events()).toHaveLength(3)
  })

  it("continues completed print/RPC runs without a UI and reloads handlers without duplicates", async () => {
    const fixture = await extensionFixture()
    fixture.headless()
    await fixture.reply('{"context":"Resolve the finding","continue":true}')
    fixture.reload()
    fixture.reload()
    for (const reason of ["startup", "resume", "new", "fork", "reload"]) {
      await fixture.emit("session_start", { reason })
    }
    const result = await fixture.emit("agent_before_settle", {
      outcome: "completed",
      entries: [],
      context: { canContinue: false },
    })
    expect(result).toMatchObject({ continue: true, entries: [{ content: "Resolve the finding" }] })
    expect(await fixture.events()).toHaveLength(6)
    expect(fixture.messages).toHaveLength(5)
    expect(fixture.listenerCount()).toBe(0)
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

  it.each(["session_start", "session_shutdown"])("disposes pending settlement on %s", async (name) => {
    const fixture = await extensionFixture()
    const ready = path.join(fixture.root, "ready")
    await writeFile(
      fixture.executable,
      `#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(ready)}, "ready");
setInterval(() => {}, 1000);
`,
    )
    const pending = fixture.emit("agent_before_settle", {
      outcome: "completed",
      entries: [],
      context: { canContinue: true },
    })
    await vi.waitFor(async () => expect(await readFile(ready, "utf8")).toBe("ready"), { timeout: 10_000 })
    expect(fixture.listenerCount()).toBe(1)
    await fixture.reply("{}")
    await writeFile(
      fixture.executable,
      `#!${process.execPath}
process.stdout.write("{}");
`,
    )
    await fixture.emit(name, { reason: "reload" })
    expect(await pending).toBeUndefined()
    expect(fixture.listenerCount()).toBe(0)
    expect(fixture.messages).toEqual([])
    expect(fixture.warnings).toEqual([])
  })

  it.each(["reload", "context replacement"])(
    "cancels pending settlement and transfers ownership on %s",
    async (replacement) => {
      const fixture = await extensionFixture()
      await fixture.loadCopy(path.join(process.env.PI_CODING_AGENT_DIR!, "extensions/personal.mjs"))
      const ready = path.join(fixture.root, "ready")
      await writeFile(
        fixture.executable,
        `#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(ready)}, "ready");
setInterval(() => {}, 1000);
`,
      )
      const pending = fixture.emit("agent_before_settle", {
        outcome: "completed",
        entries: [],
        context: { canContinue: true },
      })
      await vi.waitFor(async () => expect(await readFile(ready, "utf8")).toBe("ready"), { timeout: 10_000 })
      expect(fixture.listenerCount()).toBe(1)
      await writeFile(
        fixture.executable,
        `#!${process.execPath}
process.stdout.write('{"context":"live handler","continue":true}');
`,
      )
      if (replacement === "reload") {
        await fixture.loadCopy(path.join(fixture.root, ".pi/reloaded.mjs"), true)
        await fixture.loadCopy(path.join(process.env.PI_CODING_AGENT_DIR!, "extensions/reloaded.mjs"))
      } else {
        fixture.replaceContext()
      }
      await fixture.emit("session_start", { reason: "reload" })
      expect(await pending).toBeUndefined()
      expect(fixture.listenerCount()).toBe(0)
      expect(fixture.messages).toMatchObject([{ content: "live handler" }])
      expect(
        await fixture.emit("agent_before_settle", {
          outcome: "completed",
          entries: [],
          context: { canContinue: true },
        }),
      ).toMatchObject({
        continue: true,
        entries: [{ content: "live handler" }],
      })
      expect(fixture.listenerCount()).toBe(0)
      expect(fixture.warnings).toEqual([])
    },
  )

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

  it("finds the main checkout executable from a personal module in a nested linked worktree directory", async () => {
    const fixture = await extensionFixture()
    await fixture.loadCopy(path.join(process.env.PI_CODING_AGENT_DIR!, "extensions/rulecast.mjs"), true)
    const nested = path.join(fixture.root, "packages/nested")
    await mkdir(nested, { recursive: true })
    fixture.changeCwd(nested)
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
