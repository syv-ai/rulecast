import { chmod, writeFile } from "node:fs/promises"
import path from "node:path"
import { describe, expect, test } from "vitest"

import { memoryCache } from "../../../src/core/detection/cache"
import { type DetectorRuleInput, defaultDetectorSettings } from "../../../src/core/types"
import { commandDetector } from "../../../src/detectors/command/detector"
import type { CommandConfig } from "../../../src/detectors/command/schema"
import { createProject, fromDisk } from "../../helpers/project"

async function script(root: string, name: string, body: string): Promise<string> {
  const file = path.join(root, name)
  await writeFile(file, `#!/bin/sh\n${body}\n`)
  await chmod(file, 0o755)
  return `./${name}`
}

const ruleFor = (config: unknown, files: string[]): DetectorRuleInput<CommandConfig> => ({
  id: "exit-rule",
  config: commandDetector.schema.parse(config),
  files,
  context: [],
})

const run = (cwd: string, rule: DetectorRuleInput<CommandConfig>) =>
  commandDetector.run({
    event: "verify",
    rules: [rule],
    changes: new Map(),
    read: fromDisk(cwd),
    cache: memoryCache(),
    settings: defaultDetectorSettings(),
    cwd,
    signal: new AbortController().signal,
    deadlineAt: Date.now() + 60_000,
  })

describe("command detector, output: exit", () => {
  test("non-zero exit is one finding per given file at line 1, text carries stderr", async () => {
    const root = await createProject({ "a.py": "x\n", "b.py": "y\n" })
    const command = await script(root, "check.sh", "echo 'a.py: bad thing' >&2\nexit 1")
    const result = await run(root, ruleFor({ run: [command], output: "exit" }, ["a.py", "b.py"]))
    expect(result.errors).toEqual([])
    expect(result.findings.map((finding) => [finding.match.file, finding.match.line])).toEqual([
      ["a.py", 1],
      ["b.py", 1],
    ])
    expect(result.findings[0]!.match.wholeFile).toBe(true)
    expect(result.findings[0]!.match.text).toBe("./check.sh exited 1: a.py: bad thing")
  })

  test("zero exit is clean", async () => {
    const root = await createProject({ "a.py": "x\n" })
    const command = await script(root, "check.sh", "exit 0")
    const result = await run(root, ruleFor({ run: [command], output: "exit" }, ["a.py"]))
    expect(result).toEqual({ findings: [], errors: [] })
  })

  test("a code in exit_codes.error is a detector error", async () => {
    const root = await createProject({ "a.py": "x\n" })
    const command = await script(root, "check.sh", "echo 'bad config' >&2\nexit 2")
    const result = await run(root, ruleFor({ run: [command], output: "exit", exit_codes: { error: [2] } }, ["a.py"]))
    expect(result.findings).toEqual([])
    expect(result.errors).toEqual([{ rule: "exit-rule", message: "./check.sh exited 2: bad config" }])
  })

  test("a missing executable is a detector error naming it", async () => {
    const root = await createProject({ "a.py": "x\n" })
    const result = await run(root, ruleFor({ run: ["rulecast-no-such-tool"], output: "exit" }, ["a.py"]))
    expect(result.findings).toEqual([])
    expect(result.errors).toEqual([{ rule: "exit-rule", message: "command not found: rulecast-no-such-tool" }])
  })

  test("rejects stream, rules and captures, which need output to read", () => {
    for (const extra of [{ stream: "stderr" }, { rules: ["E1"] }, { captures: ["layer"] }]) {
      const parsed = commandDetector.schema.safeParse({ run: ["./c"], output: "exit", ...extra })
      expect(parsed.success, JSON.stringify(extra)).toBe(false)
    }
  })
})

describe("command detector, redact", () => {
  const finding = 'echo \'[{"file":"keys.py","line":1,"message":"secret"}]\''

  test("a redacting rule never carries the source line, and marks the match redacted", async () => {
    const root = await createProject({ "keys.py": 'token = "ghp_secretsecret"\n' })
    const command = await script(root, "scan.sh", finding)
    const result = await run(root, ruleFor({ run: [command], redact: true }, ["keys.py"]))
    expect(result.errors).toEqual([])
    expect(result.findings[0]!.match.text).toBe("[redacted]")
    expect(result.findings[0]!.match.redacted).toBe(true)
  })

  test("without redact the text is the source at the finding", async () => {
    const root = await createProject({ "keys.py": 'token = "ghp_secretsecret"\n' })
    const command = await script(root, "scan.sh", finding)
    const result = await run(root, ruleFor({ run: [command] }, ["keys.py"]))
    expect(result.findings[0]!.match.text).toContain("ghp_secretsecret")
    expect(result.findings[0]!.match.redacted).toBeUndefined()
  })
})
