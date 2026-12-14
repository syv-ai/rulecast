import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path, { delimiter } from "node:path"

import { describe, expect, test } from "vitest"
import { codexProvider } from "../../../../src/detectors/llm/providers/codex"
import type { LlmRequest } from "../../../../src/detectors/llm/providers/types"

const result = { findings: [{ rule: "r1", line: 2, reason: "prints" }] }

async function setup(scenario = "success") {
  const root = await mkdtemp(path.join(tmpdir(), "rulecast-codex-test-"))
  const bin = path.join(root, "bin")
  await mkdir(bin)
  const script = path.join(bin, "codex")
  await writeFile(
    script,
    `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv[2] === '--version') { console.log('codex-cli 0.177.4'); process.exit(0); }
if (process.argv[2] === 'login' && process.argv[3] === 'status') process.exit(1);
if (process.argv[2] === 'exec') {
  if (process.env.HOME !== require('node:path').resolve(process.env.REQUEST_CWD, 'relative-home') || process.env.CODEX_HOME !== require('node:path').resolve(process.env.REQUEST_CWD, 'relative-codex')) process.exit(9);
  const out = process.argv[process.argv.indexOf('--output-last-message') + 1];
  fs.writeFileSync(out, process.env.SCENARIO === 'malformed' ? '{' : JSON.stringify(${JSON.stringify(result)}));
  const events = {
    success: [{type:'turn.completed'}],
    failed: [{type:'turn.failed'}],
    missing: [{type:'item.completed'}],
    incomplete: [{type:'turn.completed'}, {type:'turn.failed'}],
  }[process.env.SCENARIO] ?? [{type:'turn.completed'}];
  for (const event of events) console.log(JSON.stringify(event));
  process.exit(process.env.SCENARIO === 'exit' ? 7 : 0);
}
process.exit(1);
`,
  )
  await chmod(script, 0o700)
  const cwd = path.join(root, "project")
  await mkdir(cwd)
  const request: LlmRequest = {
    model: "gpt-5-mini",
    prompt: "synthetic prompt",
    settings: { provider: "codex", model: null, baseUrl: null, apiKeyEnv: "", maxFilesPerVerify: 10 },
    env: {
      PATH: `${bin}${delimiter}${path.dirname(process.execPath)}`,
      HOME: "relative-home",
      CODEX_HOME: "relative-codex",
      SCENARIO: scenario,
      REQUEST_CWD: cwd,
    },
    cwd,
    signal: AbortSignal.timeout(5000),
  }
  return { root, request }
}

describe("Codex provider", () => {
  test("uses the native CLI and returns only a completed structured result", async () => {
    const { root, request } = await setup()
    try {
      expect(await codexProvider.ask(request)).toEqual(result.findings)
      expect(await codexProvider.available(request)).toMatchObject({ ok: true })
      await expect(codexProvider.ask({ ...request, model: "haiku" })).rejects.toThrow("exact native Codex model ID")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test.each([
    ["failed", "terminal turn was not completed"],
    ["missing", "terminal turn was not completed"],
    ["incomplete", "terminal turn was not completed"],
    ["malformed", "no valid structured findings"],
    ["exit", "process exit 7"],
  ])("rejects %s native responses", async (scenario, reason) => {
    const { root, request } = await setup(scenario)
    try {
      await expect(codexProvider.ask(request)).rejects.toThrow(reason)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
