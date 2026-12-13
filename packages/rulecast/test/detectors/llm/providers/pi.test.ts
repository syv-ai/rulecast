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
    content: [{ type: "text", text: JSON.stringify(answer) }],
    stopReason: "stop",
    ...overrides,
  },
})
const settled = { type: "agent_settled", aborted: false }

async function fixture(
  options: {
    events?: unknown[]
    delay?: "initialization" | "inference"
    version?: string
    nodeVersion?: string
    models?: { provider: string; id: string }[]
    nativeError?: string
    missingSdk?: boolean
    activeTools?: string[]
  } = {},
) {
  const root = await createProject({
    "package.json": JSON.stringify({
      name: "@earendil-works/pi-coding-agent",
      version: options.version ?? "1.10.0",
      type: "module",
      bin: { pi: "dist/bundle/cli.js" },
      exports: { ".": { import: "./public-sdk.mjs" } },
    }),
    "dist/bundle/cli.js": "throw new Error('CLI must never be executed')",
    "runtime/node":
      '#!/bin/sh\nif [ "$1" = "--version" ]; then\n  printf "%s\\n" "$RULECAST_TEST_NODE_VERSION"\nelse\n  exec "$RULECAST_TEST_NODE" "$@"\nfi\n',
    "native-agent/profile-sentinel": "native profile",
    "AGENTS.md": "PROJECT CONTEXT SENTINEL",
    "SYSTEM.md": "SYSTEM SENTINEL",
    "APPEND_SYSTEM.md": "APPEND SENTINEL",
    "a.py": "def f():\n    print('x')\n",
  })
  const recordPath = path.join(root, "record.json")
  const initPath = path.join(root, "init.json")
  if (!options.missingSdk) {
    await writeFile(
      path.join(root, "public-sdk.mjs"),
      `import fs from 'node:fs';
import path from 'node:path';
const options = ${JSON.stringify(options)};
const models = options.models ?? [{provider:'anthropic',id:'claude-sonnet-5'}];
const hang = async () => { process.on('SIGTERM', () => {}); await new Promise(() => setInterval(() => {}, 1000)); };
export const ModelRuntime = {
  async create(config) {
    fs.writeFileSync(${JSON.stringify(initPath)}, JSON.stringify({cwd:process.cwd(),config}));
    if(options.delay === 'initialization') await hang();
    if(options.nativeError) throw new Error(options.nativeError);
    if(config.allowModelNetwork !== false || config.authPath || config.modelsPath) throw new Error('native configuration lost');
    return {getAvailable:async () => models};
  }
};
export const SettingsManager = {inMemory:settings => settings};
export const SessionManager = {inMemory:cwd => ({cwd,messages:[]})};
export const createExtensionRuntime = () => ({});
export async function createAgentSession(config) {
  const loader = config.resourceLoader;
  if(loader.getExtensions().extensions.length || loader.getExtensions().errors.length || loader.getSkills().skills.length || loader.getPrompts().prompts.length || loader.getThemes().themes.length || loader.getAgentsFiles().agentsFiles.length || loader.getAppendSystemPrompt().length || loader.getAppendSystemPromptSources().length || loader.getSystemPromptSource() !== undefined) throw new Error('inherited resources');
  await loader.reload();
  if(config.tools.length || config.customTools.length || config.settingsManager.compaction.enabled || config.settingsManager.retry.enabled || config.settingsManager.cacheWarming !== 'off' || config.sessionManager.messages.length) throw new Error('unsafe session');
  if(!models.includes(config.model)) throw new Error('not the selected catalog object');
  const selected = config.model;
  models.splice(0,models.length,{provider:'gateway',id:'anthropic/claude-sonnet-5'});
  let listener;
  let aborted = false;
  return {session:{
    model:selected,
    getActiveToolNames:() => options.activeTools ?? [],
    subscribe:fn => {listener=fn; return () => {};},
    abort:async () => {aborted=true;},
    dispose:() => {},
    waitForIdle:async () => {},
    prompt:async input => {
      fs.writeFileSync(${JSON.stringify(recordPath)},JSON.stringify({input,selected,cwd:process.cwd(),files:fs.readdirSync('.'),systemPrompt:loader.getSystemPrompt(),agentDir:process.env.PI_CODING_AGENT_DIR,home:process.env.HOME,authEnv:process.env.PI_TEST_AUTH,profile:fs.readFileSync(path.join(process.env.PI_CODING_AGENT_DIR,'profile-sentinel'),'utf8')}));
      if(options.delay === 'inference') await hang();
      for(const event of options.events ?? ${JSON.stringify([ended(), settled])}) {
        listener(event);
        if(aborted) {listener({type:'agent_settled',aborted:true}); break;}
      }
    }
  }};
}
`,
    )
  }
  const entry = path.join(root, "dist/bundle/cli.js")
  await chmod(entry, 0o755)
  await chmod(path.join(root, "runtime/node"), 0o755)
  const request: LlmRequest = {
    cwd: root,
    model: "anthropic/claude-sonnet-5",
    prompt: "Check only the supplied file.\n",
    settings: { ...defaultDetectorSettings().llm, provider: "pi" },
    env: {
      PATH: `${path.join(root, "runtime")}${path.delimiter}${process.env.PATH}`,
      RULECAST_TEST_NODE: process.execPath,
      RULECAST_TEST_NODE_VERSION: options.nodeVersion ?? "v22.19.0",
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
    record: async () => JSON.parse(await readFile(recordPath, "utf8")),
    initialization: async () => JSON.parse(await readFile(initPath, "utf8")),
  }
}

afterEach(() => vi.unstubAllEnvs())

describe("Pi public SDK provider", () => {
  test("isolates resources and tools, keeps native auth, pins the selected object across catalog mutation and cleans scratch", async () => {
    const f = await fixture()
    expect(await f.provider.ask(f.request)).toEqual(answer.findings)
    const record = await f.record()
    expect(record).toMatchObject({
      input: f.request.prompt,
      agentDir: f.request.env.PI_CODING_AGENT_DIR,
      home: f.root,
      authEnv: "native-auth-sentinel",
      profile: "native profile",
      selected: { provider: "anthropic", id: "claude-sonnet-5" },
      files: [],
    })
    expect(record.cwd).not.toBe(f.root)
    expect(record.systemPrompt).toContain('"findings"')
    expect(record.systemPrompt).not.toContain("SENTINEL")
    await expect(access(record.cwd)).rejects.toThrow()
    expect(await f.provider.available(f.request)).toMatchObject({ ok: true })
  })

  test("returns complete findings larger than the worker stdout pipe buffer", async () => {
    const findings = [{ ...answer.findings[0]!, reason: "large finding ".repeat(160_000) }]
    const f = await fixture({
      events: [ended({ content: [{ type: "text", text: JSON.stringify({ findings }) }] }), settled],
    })
    expect(await f.provider.ask(f.request)).toEqual(findings)
    await expect(access((await f.record()).cwd)).rejects.toThrow()
  })

  test.each([
    {
      model: "anthropic/claude-sonnet-5",
      models: [
        { provider: "gateway", id: "anthropic/claude-sonnet-5" },
        { provider: "anthropic", id: "claude-sonnet-5" },
      ],
      selected: { provider: "anthropic", id: "claude-sonnet-5" },
    },
    {
      model: "openrouter/openrouter/free",
      models: [
        { provider: "openrouter", id: "free" },
        { provider: "openrouter", id: "openrouter/free" },
        { provider: "gateway", id: "openrouter/openrouter/free" },
      ],
      selected: { provider: "openrouter", id: "openrouter/free" },
    },
  ])("selects exact provider and full slash-containing ID: $model", async ({ model, models, selected }) => {
    const f = await fixture({ models })
    expect(await f.provider.ask({ ...f.request, model })).toEqual(answer.findings)
    expect((await f.record()).selected).toEqual(selected)
  })

  test.each(
    [
      [{ provider: "gateway", id: "anthropic/claude-sonnet-5" }],
      [{ provider: "anthropic", id: "claude-sonnet-5-latest" }],
      [{ provider: "anthropic", id: "CLAUDE-SONNET-5" }],
      [{ provider: "Anthropic", id: "claude-sonnet-5" }],
      [],
    ].map((models) => ({ models })),
  )("never infers with a nonexact available catalog %#", async ({ models }) => {
    const f = await fixture({ models })
    await expect(f.provider.ask(f.request)).rejects.toThrow(/exact model.*inference was not started/)
    await expect(f.record()).rejects.toThrow()
  })

  test("requires explicit provider and rejects an unexpectedly active tool before inference", async () => {
    const f = await fixture({ activeTools: ["bash"] })
    await expect(f.provider.ask({ ...f.request, model: "claude-sonnet-5" })).rejects.toThrow(/provider\/model/)
    await expect(f.initialization()).rejects.toThrow()
    await expect(f.provider.ask(f.request)).rejects.toThrow(/empty tool set/)
    await expect(f.record()).rejects.toThrow()
  })

  test.each(["Authentication failed", "Malformed native model configuration"])(
    "reports native runtime errors: %s",
    async (nativeError) => {
      const f = await fixture({ nativeError })
      await expect(f.provider.ask(f.request)).rejects.toThrow(nativeError)
      await expect(f.record()).rejects.toThrow()
    },
  )

  test.each(["profiles/native-agent", "~/custom-agent"])(
    "normalizes the native profile from %s before changing cwd",
    async (agentDir) => {
      const f = await fixture()
      const expected = path.join(f.root, agentDir.startsWith("~/") ? agentDir.slice(2) : agentDir)
      await mkdir(expected, { recursive: true })
      await writeFile(path.join(expected, "profile-sentinel"), "custom native profile")
      await f.provider.ask({ ...f.request, env: { ...f.request.env, HOME: ".", PI_CODING_AGENT_DIR: agentDir } })
      expect(await f.record()).toMatchObject({ agentDir: expected, profile: "custom native profile" })
    },
  )

  test.each(["initialization", "inference"] as const)(
    "kills a SIGTERM-ignoring child during %s and removes its cwd before rejecting",
    async (delay) => {
      const f = await fixture({ delay })
      const controller = new AbortController()
      const pending = f.provider.ask({ ...f.request, signal: controller.signal })
      const rejected = expect(pending).rejects.toThrow()
      let record: { cwd: string } | undefined
      for (let i = 0; i < 200; i++) {
        record = await (delay === "initialization" ? f.initialization() : f.record()).catch(() => undefined)
        if (record) break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      controller.abort()
      await rejected
      expect(record).toBeDefined()
      await expect(access(record!.cwd)).rejects.toThrow()
      if (delay === "initialization") await expect(f.record()).rejects.toThrow()
    },
  )

  test("resolves a native PATH symlink rather than executing the CLI", async () => {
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

  test.each(["error", "aborted", "toolUse", "deferred", "length"])(
    "rejects unsuccessful assistant stop reason %s",
    async (stopReason) => {
      const f = await fixture({ events: [ended({ stopReason }), settled] })
      await expect(f.provider.ask(f.request)).rejects.toThrow(/assistant failed/)
    },
  )

  test.each(
    [
      [ended({ errorMessage: "Authentication failed" }), settled],
      [ended(), { type: "agent_settled", aborted: true }],
      [ended()],
      [{ type: "agent_end", messages: [ended().message] }, settled],
      [ended(), settled, { type: "message_start" }, settled],
      [ended({ content: [{ type: "text", text: '{"findings":[{"line":0}]}' }] }), settled],
      [ended({ content: [{ type: "thinking", text: JSON.stringify(answer) }] }), settled],
      [
        ended({ content: [{ type: "toolCall", id: "1", name: "bash", arguments: { command: "touch sentinel" } }] }),
        settled,
      ],
    ].map((events) => ({ events })),
  )("rejects incomplete, aborted, tool-bearing or invalid output %#", async ({ events }) => {
    const f = await fixture({ events })
    await expect(f.provider.ask(f.request)).rejects.toThrow()
  })

  test.each(["v20.19.0", "v22.18.0"])(
    "reports unsupported external Node %s before importing SDK",
    async (nodeVersion) => {
      const f = await fixture({ nodeVersion })
      await expect(f.provider.ask(f.request)).rejects.toThrow(/Node >=22\.19\.0/)
      expect(await f.provider.available(f.request)).toMatchObject({ ok: false })
      await expect(f.initialization()).rejects.toThrow()
    },
  )

  test("fails closed for missing SDK exports, wrappers and unsupported packages", async () => {
    for (const options of [{ version: "1.9.9" }, { version: "unknown" }, { missingSdk: true }]) {
      const f = await fixture(options)
      await expect(f.provider.ask(f.request)).rejects.toBeInstanceOf(LlmUnavailableError)
      expect(await f.provider.available(f.request)).toMatchObject({ ok: false })
      await expect(f.initialization()).rejects.toThrow()
    }
    const f = await fixture()
    for (const entry of [path.join(f.root, "missing"), "/bin/sh"]) {
      const request = { ...f.request, env: { ...f.request.env, RULECAST_PI_CLI: entry } }
      await expect(f.provider.ask(request)).rejects.toThrow(/RULECAST_PI_CLI/)
      expect(await f.provider.available(request)).toMatchObject({ ok: false })
    }
  })

  test("detector retains grounding and changed-line filtering", async () => {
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
  })
})
