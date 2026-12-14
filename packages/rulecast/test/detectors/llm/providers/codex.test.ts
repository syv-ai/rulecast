import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path, { delimiter } from "node:path"

import { describe, expect, test } from "vitest"
import { codexProvider } from "../../../../src/detectors/llm/providers/codex"
import type { LlmRequest } from "../../../../src/detectors/llm/providers/types"

const result = { findings: [{ rule: "r1", line: 2, reason: "prints" }] }

describe("Codex provider", () => {
  test("uses the native CLI and returns only a completed structured result", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "rulecast-codex-test-"))
    const bin = path.join(root, "bin")
    await mkdir(bin)
    const script = path.join(bin, "codex")
    await writeFile(
      script,
      `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv[2] === '--version') { console.log('codex-cli 0.177.4'); process.exit(0); }
if (process.argv[2] === 'login' && process.argv[3] === 'status') process.exit(0);
if (process.argv[2] === 'exec') {
  const out = process.argv[process.argv.indexOf('--output-last-message') + 1];
  fs.writeFileSync(out, JSON.stringify(${JSON.stringify(result)}));
  console.log(JSON.stringify({type:'turn.completed'}));
  process.exit(0);
}
process.exit(1);
`,
    )
    await chmod(script, 0o700)
    try {
      const request: LlmRequest = {
        model: "gpt-5-mini",
        prompt: "synthetic prompt",
        settings: { provider: "codex", model: null, baseUrl: null, apiKeyEnv: "", maxFilesPerVerify: 10 },
        env: { PATH: `${bin}${delimiter}${path.dirname(process.execPath)}`, HOME: root, CODEX_HOME: root },
        cwd: root,
        signal: AbortSignal.timeout(5000),
      }
      expect(await codexProvider.ask(request)).toEqual(result.findings)
      expect(await codexProvider.available(request)).toMatchObject({ ok: true })
      await expect(codexProvider.ask({ ...request, model: "haiku" })).rejects.toThrow("exact native Codex model ID")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
