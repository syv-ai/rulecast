import { describe, expect, test } from "vitest"
import { stringify } from "yaml"

import { compile } from "../../../src/core/compile/project"
import { proofRule } from "../../../src/core/compile/rule"
import { createRegistry } from "../../../src/core/detection/registry"
import { selectDetectorRules, selectTouchRules } from "../../../src/core/detection/select"
import { fetchingRepos } from "../../../src/core/repos/provider"
import { builtinDetectors } from "../../../src/detectors"
import { TEST_HOME } from "../../helpers/home"
import { createProject } from "../../helpers/project"

const registry = createRegistry([...builtinDetectors])

const docs = {
  "docs/conventions.md": "# Conventions\n\n## Todos\nNo TODO comments.\n\n## Errors\nRaise domain errors.\n",
}

async function compileRules(...rules: unknown[]) {
  const root = await createProject({
    ...docs,
    ".rulecast-config.yaml": stringify({ repos: [{ repo: "local", rules }] }),
  })
  return compile({ root, registry, repos: fetchingRepos(TEST_HOME) })
}

const errorsOf = async (...rules: unknown[]) =>
  (await compileRules(...rules)).diagnostics
    .filter((diagnostic) => diagnostic.level === "error")
    .map((diagnostic) => diagnostic.message)

const external = (extra: Record<string, unknown> = {}) => ({
  id: "no-todo",
  name: "No TODO comments",
  enforced_by: { external: { run: ["node", "scripts/no-todo.js"] } },
  context: ["@docs/conventions.md#todos"],
  ...extra,
})

const structure = (extra: Record<string, unknown> = {}) => ({
  id: "domain-errors",
  name: "Services raise domain errors",
  enforced_by: { structure: "HTTPException is not importable outside api/" },
  context: ["@docs/conventions.md#errors"],
  ...extra,
})

const regexRule = {
  id: "no-print",
  name: "No print",
  detect: { regex: { pattern: "print\\(" } },
  message: "no print",
}

describe("enforced_by", () => {
  test("external rule compiles with no detector, no stages, and a command proof", async () => {
    const project = await compileRules(external())
    expect(project.diagnostics).toEqual([])
    const rule = project.rules[0]!
    expect(rule.detector).toBeNull()
    expect(rule.stages).toEqual([])
    expect(rule.enforcedBy).toMatchObject({
      kind: "external",
      run: ["node", "scripts/no-todo.js"],
      proof: { kind: "command", config: { run: ["node", "scripts/no-todo.js"], output: "exit" } },
    })
  })

  test("external rule with output json and rules compiles", async () => {
    const project = await compileRules(
      external({
        enforced_by: {
          external: { run: ["ruff", "check", "--output-format", "json"], output: "json", rules: ["RUF100"] },
        },
      }),
    )
    expect(project.diagnostics).toEqual([])
    expect(project.rules[0]!.enforcedBy).toMatchObject({ kind: "external", proof: { config: { rules: ["RUF100"] } } })
  })

  test("structure rule compiles with no detector and no stages", async () => {
    const project = await compileRules(structure())
    expect(project.diagnostics).toEqual([])
    const rule = project.rules[0]!
    expect(rule.detector).toBeNull()
    expect(rule.stages).toEqual([])
    expect(rule.enforcedBy).toEqual({ kind: "structure", note: "HTTPException is not importable outside api/" })
  })

  test("enforced_by with detect is rejected", async () => {
    expect(await errorsOf(external({ detect: { regex: { pattern: "TODO" } }, message: "m" }))).toEqual([
      "enforced_by replaces detect: use one",
    ])
  })

  test("enforced_by without context is rejected", async () => {
    expect(await errorsOf(external({ context: undefined }))).toEqual([
      "enforced_by needs context: the section that states the convention it enforces",
    ])
  })

  test("enforced_by rejects keys that only a rulecast detector uses", async () => {
    for (const [key, value] of Object.entries({
      message: "m",
      stages: ["touch"],
      scope: "container",
      refuse_write: true,
      expect: "quiet",
      context_by_rule: { E1: "@docs/conventions.md#todos" },
    })) {
      const errors = await errorsOf(external({ [key]: value }))
      expect(errors, key).toHaveLength(1)
      expect(errors[0], key).toMatch(new RegExp(`^${key} `))
    }
  })

  test("structure rule with examples is rejected", async () => {
    expect(await errorsOf(structure({ examples: { bad: [{ path: "a.py", code: "x" }] } }))).toEqual([
      "a structure rule has nothing to run its examples through",
    ])
  })

  test("external rule with baseline examples is rejected", async () => {
    const baseline = [{ path: "a.py", before: "", after: "TODO", expect: { new: [1] } }]
    expect(await errorsOf(external({ examples: { baseline } }))).toEqual([
      "baseline examples judge an edit; an external check judges a file",
    ])
  })
})

describe("proofRule", () => {
  test("detector rule is itself, external gives a verify-stage command rule, touch and structure give null", async () => {
    const touch = { id: "touch-todo", name: "Todos", context: ["@docs/conventions.md#todos"] }
    const project = await compileRules(regexRule, external(), structure(), touch)
    expect(project.diagnostics).toEqual([])
    const [detector, ext, struct, guidance] = project.rules
    expect(proofRule(detector!)).toBe(detector)
    const proof = proofRule(ext!)
    expect(proof).toMatchObject({
      id: "no-todo",
      detector: { kind: "command" },
      message: "No TODO comments",
      stages: ["verify"],
    })
    expect(proof!.detector.captures).toEqual(["message", "ruleId", "severity"])
    expect(proofRule(struct!)).toBeNull()
    expect(proofRule(guidance!)).toBeNull()
  })
})

describe("provenance", () => {
  test("round-trips", async () => {
    const project = await compileRules(
      external({
        provenance: {
          correction: "No TODO comments in shipped code",
          from: "session 2026-12-19",
          not_higher: "no type can forbid a comment",
        },
      }),
      regexRule,
    )
    expect(project.diagnostics).toEqual([])
    expect(project.rules[0]!.provenance).toEqual({
      correction: "No TODO comments in shipped code",
      from: "session 2026-12-19",
      notHigher: "no type can forbid a comment",
    })
    expect(project.rules[1]!.provenance).toBeNull()
  })
})

describe("selection", () => {
  test("external and structure rules are never selected", async () => {
    const project = await compileRules(external(), structure())
    const files = ["a.py", "docs/conventions.md"]
    expect(selectDetectorRules(project.rules, "edit", files, new Set())).toEqual([])
    expect(selectDetectorRules(project.rules, "verify", files, new Set())).toEqual([])
    expect(selectTouchRules(project.rules, files, new Set(), new Set())).toEqual([])
  })
})

describe("removed detectors", () => {
  test.each(["linter", "hook"])("%s is gone with a hint", async (kind) => {
    expect(await errorsOf({ id: "old", name: "Old", detect: { [kind]: { tool: "ruff" } }, message: "m" })).toEqual([
      `unknown detector "${kind}": removed in 0.22.0, use enforced_by: external`,
    ])
  })
})
