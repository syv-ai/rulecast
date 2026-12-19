import { writeFile } from "node:fs/promises"
import path from "node:path"
import { describe, expect, test } from "vitest"

import type { ExampleResult } from "../../src/core/examples"
import { proofKey, readProofs, recordable, writeProofs } from "../../src/core/proof-cache"
import { createProject } from "../helpers/project"
import { rule } from "../helpers/rules"

const external = (run: string[], code = "x  # TODO\n") =>
  rule({
    id: "no-todo",
    detector: { kind: "command", config: { run, output: "exit" }, captures: [] },
    examples: { bad: [{ path: "a.py", code }], good: [{ path: "a.py", code: "x\n" }], baseline: [] },
  })

const result = (passed: boolean, error?: string): ExampleResult => ({
  rule: "no-todo",
  outcomes: [
    {
      kind: "bad",
      index: 0,
      path: "a.py",
      passed,
      expected: { fires: true },
      findings: [],
      failures: passed ? [] : ["x"],
      ...(error && { error }),
    },
  ],
  recall: { matched: 1, total: 1 },
  precision: { correct: 1, total: 1 },
  missing: false,
  empty: false,
  skipped: false,
  fixes: { passed: 0, total: 0 },
})

describe("proofKey", () => {
  test("changes when run or an example changes", async () => {
    const root = await createProject({})
    const base = await proofKey(external(["tool"]), root)
    expect(await proofKey(external(["tool"]), root)).toBe(base)
    expect(await proofKey(external(["tool", "--strict"]), root)).not.toBe(base)
    expect(await proofKey(external(["tool"], "y  # TODO\n"), root)).not.toBe(base)
  })

  test("editing the script a run names changes it", async () => {
    const root = await createProject({ "scripts/no-todo.js": "process.exit(1)\n" })
    const proof = external(["node", "scripts/no-todo.js"])
    const before = await proofKey(proof, root)
    await writeFile(path.join(root, "scripts/no-todo.js"), "process.exit(0)\n")
    expect(await proofKey(proof, root)).not.toBe(before)
  })
})

describe("recorded proofs", () => {
  test("only a passing result with no detector error is recordable", () => {
    expect(recordable(result(true))).toBe(true)
    expect(recordable(result(false))).toBe(false)
    expect(recordable(result(false, "command not found: tool"))).toBe(false)
  })

  test("round-trip through proofs.json, and a missing file is nothing recorded", async () => {
    const dir = await createProject({})
    expect(await readProofs(dir)).toEqual(new Map())
    await writeProofs(dir, new Map([["k", result(true)]]))
    expect(await readProofs(dir)).toEqual(new Map([["k", result(true)]]))
  })
})
