import { describe, expect, test } from "vitest"

import { runCli } from "../helpers/cli"
import { localConfig } from "../helpers/config"
import { createRepo } from "../helpers/git"

const DOC = "# Conventions\n\n## Todos\nNo TODO comments.\n\n## Errors\nRaise domain errors.\n"

/** Exits 1 when any file it is given contains TODO; exits 2 with a message on --broken. */
const NO_TODO = [
  'const fs = require("node:fs")',
  "const args = process.argv.slice(2)",
  'if (args.includes("--broken")) { console.error("no-todo: bad config"); process.exit(2) }',
  'const hit = args.filter((file) => fs.readFileSync(file, "utf8").includes("TODO"))',
  'for (const file of hit) console.error(file + ": TODO")',
  "process.exit(hit.length > 0 ? 1 : 0)",
  "",
].join("\n")

const external = (extra: Record<string, unknown> = {}, run = ["node", "scripts/no-todo.js"]) => ({
  id: "no-todo",
  name: "No TODO comments",
  files: "\\.py$",
  enforced_by: { external: { run } },
  context: ["@docs/conventions.md#todos"],
  examples: {
    bad: [{ path: "app/a.py", code: "x = 1  # TODO\n" }],
    good: [{ path: "app/a.py", code: "x = 1\n" }],
  },
  ...extra,
})

const structure = {
  id: "domain-errors",
  name: "Services raise domain errors",
  enforced_by: { structure: "HTTPException is not importable outside api/" },
  context: ["@docs/conventions.md#errors"],
}

const project = (rules: Record<string, unknown>[]) =>
  createRepo({
    ".rulecast-config.yaml": localConfig(rules),
    "docs/conventions.md": DOC,
    "scripts/no-todo.js": NO_TODO,
    "app/b.py": "y = 2\n",
  })

describe("rulecast test, external and structure rules", () => {
  test("runs an external rule's bad example through the tool, and its good example passes on exit 0", async () => {
    const root = await project([external()])
    const result = await runCli(root, ["test", "--format", "json"])
    expect(result.code).toBe(0)
    const report = JSON.parse(result.stdout).rules[0]
    expect(report).toMatchObject({ rule: "no-todo", detector: "command", layer: "external", status: "passed" })
    expect(
      report.examples.outcomes.map((outcome: { kind: string; passed: boolean }) => [outcome.kind, outcome.passed]),
    ).toEqual([
      ["good", true],
      ["bad", true],
    ])
  })

  test("an external rule whose tool is missing fails with not found", async () => {
    const root = await project([external({}, ["rulecast-no-such-tool"])])
    const result = await runCli(root, ["test", "no-todo"])
    expect(result.code).toBe(1)
    expect(result.stdout).toContain("command not found: rulecast-no-such-tool")
  })

  test("a good example where the tool errors fails and shows the tool's stderr", async () => {
    const root = await project([external({}, ["node", "scripts/no-todo.js", "--broken"])])
    const result = await runCli(root, ["test", "no-todo"])
    expect(result.code).toBe(1)
    expect(result.stdout).toContain("good[0] app/a.py — fired at line 1")
    expect(result.stdout).toContain("no-todo: bad config")
  })

  test("--against and --history on an external rule are usage errors", async () => {
    const root = await project([external()])
    for (const flags of [["--against", "."], ["--history"]]) {
      const result = await runCli(root, ["test", "no-todo", ...flags])
      expect(result.code, flags.join(" ")).toBe(2)
      expect(result.stderr).toContain(
        "no-todo is enforced by external: --against and --history measure rulecast detectors",
      )
    }
  })

  test("--against over every rule leaves external rules out", async () => {
    const root = await project([external()])
    const result = await runCli(root, ["test", "--against", ".", "--format", "json"])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout).rules).toEqual([])
  })

  test("test on a structure rule says structure", async () => {
    const root = await project([structure])
    const result = await runCli(root, ["test", "domain-errors"])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("domain-errors is enforced by structure")
    const json = JSON.parse((await runCli(root, ["test", "domain-errors", "--format", "json"])).stdout)
    expect(json.rules[0]).toMatchObject({ status: "structure", layer: "structure", detector: null })
  })
})

describe("rulecast run, external rules", () => {
  test("run <external-id> is a usage error", async () => {
    const root = await project([external()])
    const result = await runCli(root, ["run", "no-todo", "--all-files"])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("no-todo is enforced by external: rulecast audit proves it")
  })
})

describe("rulecast list and validate, layers", () => {
  test("list shows layer and run", async () => {
    const root = await project([external(), structure])
    const result = await runCli(root, ["list"])
    expect(result.stdout).toContain("no-todo  external  [local]")
    expect(result.stdout).toContain("enforced by: node scripts/no-todo.js")
    expect(result.stdout).toContain("domain-errors  structure  [local]")
    expect(result.stdout).toContain("enforced by structure: HTTPException is not importable outside api/")
    const json = JSON.parse((await runCli(root, ["list", "--format", "json"])).stdout)
    expect(json.map((rule: { layer: string }) => rule.layer)).toEqual(["external", "structure"])
  })

  test("validate counts rules per layer", async () => {
    const root = await project([external(), structure])
    const result = await runCli(root, ["validate"])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("2 rules valid (1 structure, 1 external)")
  })
})
