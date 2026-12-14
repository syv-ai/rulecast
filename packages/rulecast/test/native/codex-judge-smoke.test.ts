import path from "node:path"

import { describe, expect, test } from "vitest"
import { codexProvider } from "../../src/detectors/llm/providers/codex"

const enabled = process.env.RULECAST_CODEX_PAID_SMOKE === "1"

describe("native Codex judge smoke", () => {
  test.skipIf(!enabled)(
    "judges a synthetic prompt through native Codex login",
    async () => {
      const executable = process.env.RULECAST_NATIVE_CODEX
      const nativeHome = process.env.RULECAST_NATIVE_CODEX_HOME
      const model = process.env.RULECAST_NATIVE_CODEX_MODEL
      if (!executable || !path.isAbsolute(executable) || !nativeHome || !path.isAbsolute(nativeHome) || !model) {
        throw new Error(
          "Set absolute RULECAST_NATIVE_CODEX and RULECAST_NATIVE_CODEX_HOME plus RULECAST_NATIVE_CODEX_MODEL",
        )
      }
      process.env.CODEX_HOME = nativeHome
      process.env.RULECAST_CODEX_CLI = executable
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(new Error("Codex smoke exceeded 90 seconds")), 90_000)
      try {
        const available = await codexProvider.available({
          settings: { provider: "codex", model, baseUrl: null, apiKeyEnv: "", maxFilesPerVerify: 1 },
          env: process.env,
          cwd: process.cwd(),
          signal: controller.signal,
        })
        expect(available.ok, available.detail).toBe(true)
        const findings = await codexProvider.ask({
          model,
          prompt:
            'Return {"findings":[]} for this synthetic source. Do not use any tools.\n\n## File: sample.ts\n  1 const answer = 42\n',
          settings: { provider: "codex", model, baseUrl: null, apiKeyEnv: "", maxFilesPerVerify: 1 },
          env: process.env,
          cwd: process.cwd(),
          signal: controller.signal,
        })
        expect(findings).toEqual([])
      } finally {
        clearTimeout(timer)
      }
    },
    95_000,
  )
})
