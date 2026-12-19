import { describe, expect, test } from "vitest"
import { stringify } from "yaml"

import { compile } from "../../../src/core/compile/project"
import { createRegistry } from "../../../src/core/detection/registry"
import { fetchingRepos } from "../../../src/core/repos/provider"
import { builtinDetectors } from "../../../src/detectors"
import { TEST_HOME } from "../../helpers/home"
import { createProject } from "../../helpers/project"

const registry = createRegistry([...builtinDetectors])

const docs = { "docs/conventions.md": "# Conventions\n\n## Todos\nNo TODO comments.\n" }

async function compileConfig(rules: unknown[], extra: Record<string, unknown> = {}) {
  const root = await createProject({
    ...docs,
    ".rulecast-config.yaml": stringify({ repos: [{ repo: "local", rules }], ...extra }),
  })
  return compile({ root, registry, repos: fetchingRepos(TEST_HOME) })
}

const errorsOf = async (rules: unknown[], extra: Record<string, unknown> = {}) =>
  (await compileConfig(rules, extra)).diagnostics
    .filter((diagnostic) => diagnostic.level === "error")
    .map((diagnostic) => diagnostic.message)

const candidate = (extra: Record<string, unknown> = {}) => ({
  id: "no-todo",
  name: "No TODO comments",
  severity: "candidate",
  detect: { regex: { pattern: "TODO" } },
  message: "no TODO",
  stages: ["edit", "verify"],
  context: ["@docs/conventions.md#todos"],
  examples: { bad: [{ path: "a.py", code: "# TODO\n" }], good: [{ path: "a.py", code: "x = 1\n" }] },
  ...extra,
})

describe("severity: candidate", () => {
  test("compiles with its stages, detector and examples kept", async () => {
    const project = await compileConfig([candidate()])
    expect(project.diagnostics).toEqual([])
    const rule = project.rules[0]!
    expect(rule.severity).toBe("candidate")
    expect(rule.stages).toEqual(["edit", "verify"])
    expect(rule.detector).toMatchObject({ kind: "regex" })
    expect(rule.examples?.bad).toHaveLength(1)
  })

  test("escalate: true is refused", async () => {
    expect(await errorsOf([candidate({ escalate: true })])).toEqual(["a candidate delivers nothing to escalate"])
  })

  test("unattended.escalate naming it is refused", async () => {
    expect(await errorsOf([candidate()], { unattended: { escalate: ["no-todo"] } })).toEqual([
      "a candidate delivers nothing to escalate",
    ])
  })

  test.each([true, "unattended"])("refuse_write: %s is refused", async (refuse) => {
    expect(await errorsOf([candidate({ refuse_write: refuse })])).toEqual(["a candidate delivers nothing to refuse"])
  })

  test.each([
    ["touch", { id: "todo-guide", name: "Todos", severity: "candidate", context: ["@docs/conventions.md#todos"] }],
    [
      "external",
      {
        id: "no-todo-ext",
        name: "No TODO",
        severity: "candidate",
        enforced_by: { external: { run: ["node", "check.js"] } },
        context: ["@docs/conventions.md#todos"],
      },
    ],
    [
      "structure",
      {
        id: "no-todo-structure",
        name: "No TODO",
        severity: "candidate",
        enforced_by: { structure: "a type forbids it" },
        context: ["@docs/conventions.md#todos"],
      },
    ],
  ])("a %s candidate is refused: it has no detector to backtest", async (_kind, rule) => {
    expect(await errorsOf([rule])).toEqual(["a candidate needs a detector to backtest"])
  })
})
