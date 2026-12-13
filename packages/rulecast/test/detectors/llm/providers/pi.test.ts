import { access, chmod, mkdir, readFile, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { afterEach, describe, expect, test, vi } from "vitest"

import { memoryCache } from "../../../../src/core/detection/cache"
import { defaultDetectorSettings } from "../../../../src/core/types"
import { llmDetector } from "../../../../src/detectors/llm/detector"
import { providerByName } from "../../../../src/detectors/llm/providers"
import type { LlmRequest } from "../../../../src/detectors/llm/providers/types"
import { LlmUnavailableError } from "../../../../src/detectors/llm/providers/types"
import { createProject, fromDisk } from "../../../helpers/project"

const answer = { findings: [{ rule: "r1", line: 2, text: "print('x')", reason: "prints" }] }
const ended = (overrides = {}) => ({
  type: "message_end",
  message: {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "not the answer" },
      { type: "text", text: JSON.stringify(answer) },
    ],
    stopReason: "stop",
    ...overrides,
  },
})
const settled = { type: "agent_settled", aborted: false }
const stream = (...events: unknown[]) => `${events.map((event) => JSON.stringify(event)).join("\n")}\n`

async function fixture(
  options: { stdout?: string; stderr?: string; code?: number; delay?: boolean; version?: string } = {},
) {
  const root = await createProject({
    "package.json": JSON.stringify({
      name: "@earendil-works/pi-coding-agent",
      version: options.version ?? "1.10.0",
      bin: { pi: "dist/bundle/cli.js" },
    }),
    "dist/bundle/cli.js": `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const input = fs.readFileSync(0, 'utf8');
fs.writeFileSync(${JSON.stringify("RECORD")}, JSON.stringify({args, input, cwd: process.cwd(), files: fs.readdirSync('.'), agentDir: process.env.PI_CODING_AGENT_DIR, authEnv: process.env.PI_TEST_AUTH, home: process.env.HOME}));
${options.delay ? "setInterval(() => {}, 1000);" : `process.stdout.write(${JSON.stringify(options.stdout ?? stream(ended(), settled))}); process.stderr.write(${JSON.stringify(options.stderr ?? "")}); process.exitCode = ${options.code ?? 0};`}
`,
    "AGENTS.md": "PROJECT CONTEXT SENTINEL",
    "SYSTEM.md": "SYSTEM SENTINEL",
    "APPEND_SYSTEM.md": "APPEND SENTINEL",
    "a.py": "def f():\n    print('x')\n",
  })
  const entry = path.join(root, "dist/bundle/cli.js")
  await writeFile(
    entry,
    (await readFile(entry, "utf8")).replace(JSON.stringify("RECORD"), JSON.stringify(path.join(root, "record.json"))),
  )
  await chmod(entry, 0o755)
  const request: LlmRequest = {
    cwd: root,
    model: "anthropic/claude-sonnet-5",
    prompt: "Check only the supplied file.\n",
    settings: { ...defaultDetectorSettings().llm, provider: "pi" },
    env: {
      PATH: process.env.PATH,
      HOME: root,
      PI_CODING_AGENT_DIR: path.join(root, "native-agent"),
      PI_TEST_AUTH: "native-auth-sentinel",
      RULECAST_PI_CLI: entry,
    },
    signal: AbortSignal.timeout(10_000),
  }
  return {
    root,
    request,
    provider: providerByName("pi"),
    record: async () => JSON.parse(await readFile(path.join(root, "record.json"), "utf8")),
  }
}

afterEach(() => vi.unstubAllEnvs())

describe("Pi public CLI provider", () => {
  test("uses isolated print JSON mode, preserves native authentication environment and exact model, and cleans scratch space", async () => {
    const f = await fixture()
    expect(await f.provider.ask(f.request)).toEqual(answer.findings)
    const record = await f.record()
    expect(record.input).toBe(f.request.prompt)
    expect(record.cwd).not.toBe(f.root)
    expect(record.files).toEqual([])
    expect(record.agentDir).toBe(f.request.env.PI_CODING_AGENT_DIR)
    expect(record.authEnv).toBe("native-auth-sentinel")
    expect(record.home).toBe(f.root)
    expect(record.args).toEqual([
      "--print",
      "--mode",
      "json",
      "--offline",
      "--no-session",
      "--no-tools",
      "--no-mcp",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--no-approve",
      "--system-prompt",
      expect.stringContaining('"findings"'),
      "--append-system-prompt",
      "",
      "--model",
      f.request.model,
    ])
    await expect(access(record.cwd)).rejects.toThrow()
    expect(await f.provider.available(f.request)).toMatchObject({ ok: true })
  })

  test("resolves a native PATH symlink to the public installed entry without a project launcher", async () => {
    const f = await fixture()
    await mkdir(path.join(f.root, "bin"))
    await symlink(f.request.env.RULECAST_PI_CLI!, path.join(f.root, "bin", "pi"))
    const env = {
      ...f.request.env,
      RULECAST_PI_CLI: undefined,
      PATH: `${path.join(f.root, "bin")}${path.delimiter}${f.request.env.PATH}`,
    }
    expect(await f.provider.ask({ ...f.request, env })).toEqual(answer.findings)
  })

  test("rejects an exit-zero authentication preflight with no settled response", async () => {
    const f = await fixture({ stdout: "", stderr: "Authentication failed", code: 0 })
    await expect(f.provider.ask(f.request)).rejects.toThrow(/Authentication failed/)
  })

  test("uses the final completed assistant after retries, never deltas or agent_end aggregates", async () => {
    const f = await fixture({
      stdout: stream(
        ended({ stopReason: "error", errorMessage: "transient" }),
        { type: "agent_end", messages: [ended().message] },
        { type: "agent_start" },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: '{"findings":[]}' } },
        ended(),
        settled,
      ),
    })
    expect(await f.provider.ask(f.request)).toEqual(answer.findings)
  })

  test.each(["error", "aborted", "toolUse", "deferred", "length"])(
    "rejects exit-zero assistant stop reason %s",
    async (stopReason) => {
      const f = await fixture({ stdout: stream(ended({ stopReason }), settled) })
      await expect(f.provider.ask(f.request)).rejects.toThrow(/assistant failed/)
    },
  )

  test.each([
    stream(ended({ errorMessage: "Authentication failed" }), settled),
    stream(ended(), { type: "agent_settled", aborted: true }),
    stream(ended()),
    stream({ type: "message_update", message: ended().message }, settled),
    stream({ type: "agent_end", messages: [ended().message] }, settled),
    stream(ended(), settled, { type: "message_start" }, settled),
    `${stream(ended(), settled)}{"type":`,
    stream(ended({ content: [{ type: "text", text: '{"findings":[{"line":0}]}' }] }), settled),
    stream(ended({ content: [{ type: "thinking", text: JSON.stringify(answer) }] }), settled),
  ])("rejects incomplete, unrelated, aborted or invalid output %#", async (stdout) => {
    const f = await fixture({ stdout })
    await expect(f.provider.ask(f.request)).rejects.toThrow()
  })

  test.each([
    "No API key found for anthropic",
    "Authentication failed",
    "No model available",
    "Unknown option --no-tools",
  ])("reports native preflight failure: %s", async (stderr) => {
    const f = await fixture({ stdout: "", stderr, code: 1 })
    await expect(f.provider.ask(f.request)).rejects.toThrow(stderr)
  })

  test("cancels the running child and removes its disposable cwd", async () => {
    const f = await fixture({ delay: true })
    const controller = new AbortController()
    const pending = f.provider.ask({ ...f.request, signal: controller.signal })
    let record: { cwd: string } | undefined
    for (let i = 0; i < 200; i++) {
      record = await f.record().catch(() => undefined)
      if (record) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    controller.abort()
    await expect(pending).rejects.toThrow()
    expect(record).toBeDefined()
    await expect(access(record!.cwd)).rejects.toThrow()
  })

  test("fails closed for missing executables, wrappers and unsupported Pi versions", async () => {
    for (const version of ["1.9.9", "unknown"]) {
      const f = await fixture({ version })
      await expect(f.provider.ask(f.request)).rejects.toBeInstanceOf(LlmUnavailableError)
    }
    const f = await fixture()
    for (const entry of [path.join(f.root, "missing"), "/bin/sh"]) {
      const request = { ...f.request, env: { ...f.request.env, RULECAST_PI_CLI: entry } }
      await expect(f.provider.ask(request)).rejects.toThrow(/RULECAST_PI_CLI/)
      expect(await f.provider.available(request)).toMatchObject({ ok: false })
    }
  })

  test("the detector resolves configured Pi models and retains grounding and changed-line filtering", async () => {
    const f = await fixture()
    for (const [key, value] of Object.entries(f.request.env)) if (value !== undefined) vi.stubEnv(key, value)
    const result = await llmDetector.run({
      event: "verify",
      cwd: f.root,
      rules: [{ id: "r1", files: ["a.py"], context: [], config: { question: "Does this print?", grounding: true } }],
      changes: new Map([["a.py", { changedLines: [[2, 2]] }]]),
      read: fromDisk(f.root),
      cache: memoryCache(),
      settings: { llm: { ...f.request.settings, model: f.request.model } },
      signal: f.request.signal,
      deadlineAt: Date.now() + 10_000,
    })
    expect(result.errors).toEqual([])
    expect(result.findings).toHaveLength(1)
    expect(result.findings[0]).toMatchObject({ rule: "r1", match: { line: 2 } })
    expect((await f.record()).args.slice(-2)).toEqual(["--model", f.request.model])
  })
})
