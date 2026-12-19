import { mkdir, readdir, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { stringify } from "yaml"

import { AUDIT_SCHEMA_VERSION } from "../../src/adapters/cli/contract"
import { runCli } from "../helpers/cli"
import { createRepo } from "../helpers/git"

const DOC =
  "# Conventions\n\n## Todos\nNo TODO comments.\n\n## Prints\nNo print calls.\n\n## Errors\nRaise domain errors.\n"

/** Exits 1 when a file it is given contains TODO. scripts/mode holding always or never overrides it. */
const NO_TODO = [
  'const fs = require("node:fs")',
  'const mode = fs.existsSync("scripts/mode") ? fs.readFileSync("scripts/mode", "utf8").trim() : ""',
  'const hit = process.argv.slice(2).filter((file) => fs.readFileSync(file, "utf8").includes("TODO"))',
  'if (mode === "always") { console.error("no-todo: config broken"); process.exit(1) }',
  'if (mode === "never") process.exit(0)',
  "process.exit(hit.length > 0 ? 1 : 0)",
  "",
].join("\n")

const external = (extra: Record<string, unknown> = {}) => ({
  id: "no-todo",
  name: "No TODO comments",
  files: "\\.py$",
  enforced_by: { external: { run: ["node", "scripts/no-todo.js"] } },
  context: ["@docs/conventions.md#todos"],
  examples: { bad: [{ path: "a.py", code: "x  # TODO\n" }], good: [{ path: "a.py", code: "x\n" }] },
  provenance: { correction: "No TODO comments in shipped code" },
  ...extra,
})

const prints = (
  examples: Record<string, unknown> = {
    bad: [{ path: "a.py", code: "print(1)\n" }],
    good: [{ path: "a.py", code: "log(1)\n" }],
  },
) => ({
  id: "no-print",
  name: "No print",
  files: "\\.py$",
  detect: { regex: { pattern: "print\\(" } },
  message: "no print",
  context: ["@docs/conventions.md#prints"],
  examples,
})

const structure = {
  id: "domain-errors",
  name: "Services raise domain errors",
  enforced_by: { structure: "HTTPException is not importable outside api/" },
  context: ["@docs/conventions.md#errors"],
}

const llm = {
  id: "judge",
  name: "Judge",
  files: "\\.py$",
  detect: { llm: { question: "Does this file print?" } },
  message: "m",
  examples: { bad: [{ path: "a.py", code: "print(1)\n" }], good: [{ path: "a.py", code: "x\n" }] },
}

const repo = (rules: unknown[], config: Record<string, unknown> = { conventions: "docs/conventions.md" }) =>
  createRepo({
    ".rulecast-config.yaml": stringify({ repos: [{ repo: "local", rules }], llm: { model: "haiku" }, ...config }),
    "docs/conventions.md": DOC,
    "scripts/no-todo.js": NO_TODO,
  })

const auditJson = async (root: string, ...flags: string[]) => {
  const result = await runCli(root, ["audit", "--format", "json", ...flags])
  const run = JSON.parse(result.stdout)
  return { code: result.code, run, report: run.projects[0] }
}

const proofs = (report: { rules: { id: string; proof: string }[] }) =>
  Object.fromEntries(report.rules.map((rule) => [rule.id, rule.proof]))

describe("rulecast audit", () => {
  test("proven, unproven, broken and n/a per rule, and the report shape", async () => {
    const root = await repo([external(), prints({ bad: [{ path: "a.py", code: "print(1)\n" }] }), structure])
    const { code, run, report } = await auditJson(root)
    expect(code).toBe(0)
    expect(run.schemaVersion).toBe(AUDIT_SCHEMA_VERSION)
    expect(run.projects.map((project: { root: string }) => project.root)).toEqual(["."])
    expect(run.passed).toBe(true)
    expect(proofs(report)).toEqual({ "no-todo": "proven", "no-print": "unproven", "domain-errors": "n/a" })
    expect(report.rules.map((rule: { layer: string }) => rule.layer)).toEqual(["external", "detector", "structure"])
    expect(report.rules[0]).toMatchObject({ provenance: true, recorded: false, failures: [] })
    expect(report.coverage.state).toBe("own")
    expect(report.passed).toBe(true)

    const broken = await repo([
      prints({ bad: [{ path: "a.py", code: "log(1)\n" }], good: [{ path: "a.py", code: "x\n" }] }),
    ])
    const failed = await auditJson(broken)
    expect(failed.code).toBe(1)
    expect(proofs(failed.report)).toEqual({ "no-print": "broken" })
    expect(failed.report.rules[0].failures).toEqual(["bad[0] a.py: expected at least one finding, found none"])
  })

  test("a tool failing on every input is unproven without a good example, and broken with one", async () => {
    const onlyBad = await repo([external({ examples: { bad: [{ path: "a.py", code: "x  # TODO\n" }] } })])
    await mode(onlyBad, "always")
    expect(proofs((await auditJson(onlyBad)).report)).toEqual({ "no-todo": "unproven" })
    const both = await repo([external()])
    await mode(both, "always")
    const { code, report } = await auditJson(both)
    expect(code).toBe(1)
    expect(report.rules[0].proof).toBe("broken")
    expect(report.rules[0].failures[0]).toMatch(/^good\[0\] a\.py: expected no finding, found 1 on line 1/)
    expect(report.rules[0].failures[0]).toContain("no-todo: config broken")
  })

  test("a dead citation is uncompiled and fails", async () => {
    const root = await repo([{ ...structure, context: ["@docs/conventions.md#gone"] }])
    const { code, report } = await auditJson(root)
    expect(code).toBe(1)
    expect(report.uncompiled).toHaveLength(1)
    expect(report.uncompiled[0]).toContain("gone")
  })

  test("--strict fails on unproven and on uncovered", async () => {
    const unproven = await repo([external(), prints({ bad: [{ path: "a.py", code: "print(1)\n" }] }), structure])
    expect((await auditJson(unproven)).code).toBe(0)
    expect((await auditJson(unproven, "--strict")).code).toBe(1)
    const uncovered = await repo([external(), structure])
    const { report } = await auditJson(uncovered, "--strict")
    expect(report.passed).toBe(false)
    expect(
      report.coverage.sections.filter((section: { coveredBy: string[] }) => section.coveredBy.length === 0),
    ).toEqual([{ file: "docs/conventions.md", slug: "prints", title: "Prints", coveredBy: [], state: "uncovered" }])
  })

  test("a section only a candidate covers is shown as such: a warning, a failure under --strict (D38, D46)", async () => {
    const root = await repo([external(), structure, { ...prints(), severity: "candidate" }])
    expect((await auditJson(root)).code).toBe(0)
    const { code, report } = await auditJson(root, "--strict")
    expect(code).toBe(1)
    expect(report.coverage.sections.find((section: { slug: string }) => section.slug === "prints")).toMatchObject({
      coveredBy: ["no-print"],
      state: "candidate",
    })
    const text = (await runCli(root, ["audit"])).stdout
    expect(text).toContain("Conventions: 3 of 4 sections covered, 1 by a candidate only")
    expect(text).toContain("  candidate only: docs/conventions.md#prints  Prints (no-print)")
  })

  test("skips llm rules without --yes", async () => {
    const root = await repo([llm])
    expect(proofs((await auditJson(root)).report)).toEqual({ judge: "skipped" })
  })

  test("reuses a recorded external proof; --ci reruns it; a broken proof is not recorded", async () => {
    const root = await repo([external()])
    expect((await auditJson(root)).report.rules[0]).toMatchObject({ proof: "proven", recorded: false })
    expect((await auditJson(root)).report.rules[0]).toMatchObject({ proof: "proven", recorded: true })
    expect((await auditJson(root, "--ci")).report.rules[0]).toMatchObject({ proof: "proven", recorded: false })

    // Broken under --ci: not recorded, so the plain run after fixing the tool runs it again.
    await mode(root, "never")
    expect((await auditJson(root, "--ci")).report.rules[0]).toMatchObject({ proof: "broken", recorded: false })
    expect((await auditJson(root)).report.rules[0]).toMatchObject({ proof: "broken", recorded: false })
    await rm(path.join(root, "scripts/mode"))
    expect((await auditJson(root)).report.rules[0]).toMatchObject({ proof: "proven", recorded: false })
  })

  test("with no conventions key it still runs and says so", async () => {
    const root = await repo([structure], {})
    const result = await runCli(root, ["audit"])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("Conventions: no conventions doc configured")
  })

  test("a disabled rule is off: not run, and its citation covers nothing", async () => {
    const root = await repo([{ ...external(), enabled: false }])
    const { report } = await auditJson(root)
    expect(report.rules[0].proof).toBe("off")
    const todos = report.coverage.sections.find((section: { slug: string }) => section.slug === "todos")
    expect(todos.coveredBy).toEqual([])
  })

  test("a conventions doc the config names but that is gone fails, even without --strict", async () => {
    const root = await repo([prints()], { conventions: "docs/moved.md" })
    const { code, report } = await auditJson(root)
    expect(report.coverage).toMatchObject({ state: "missing", path: "docs/moved.md", sections: [] })
    expect(code).toBe(1)
    expect((await runCli(root, ["audit"])).stdout).toContain("Conventions: docs/moved.md does not exist")
  })

  test("every config below is audited on its own, and a broken proof in one fails the run", async () => {
    const root = await repo([prints()])
    await mkdir(path.join(root, "packages/api/scripts"), { recursive: true })
    await mkdir(path.join(root, "packages/api/docs"), { recursive: true })
    await writeFile(path.join(root, "packages/api/docs/conventions.md"), DOC)
    await writeFile(path.join(root, "packages/api/scripts/no-todo.js"), NO_TODO)
    await writeFile(path.join(root, "packages/api/scripts/mode"), "never")
    await writeFile(
      path.join(root, "packages/api/.rulecast-config.yaml"),
      stringify({ repos: [{ repo: "local", rules: [external()] }] }),
    )
    const { code, run } = await auditJson(root)
    expect(run.projects.map((project: { root: string; passed: boolean }) => [project.root, project.passed])).toEqual([
      [".", true],
      ["packages/api", false],
    ])
    expect(run.passed).toBe(false)
    expect(code).toBe(1)
  })

  test("a good example that fired shows every line of what the tool said", async () => {
    const root = await repo([external({ enforced_by: { external: { run: ["node", "scripts/wrapped.js"] } } })])
    await writeFile(
      path.join(root, "scripts/wrapped.js"),
      'console.error("mypy....Failed\\n- hook id: mypy\\na.py:1: error: bad config"); process.exit(1)\n',
    )
    const { report } = await auditJson(root)
    expect(report.rules[0].failures.find((failure: string) => failure.startsWith("good"))).toContain(
      "mypy....Failed / - hook id: mypy / a.py:1: error: bad config",
    )
  })

  test("twice leaves no scratch dirs and gives the same report", async () => {
    const root = await repo([prints()])
    const first = await auditJson(root)
    const second = await auditJson(root)
    expect(second).toEqual(first)
    expect((await readdir(root)).filter((name) => name.startsWith(".rulecast-examples-"))).toEqual([])
  })

  test("terminal output", async () => {
    const root = await repo([external(), prints({ bad: [{ path: "a.py", code: "print(1)\n" }] }), structure])
    await writeFile(path.join(root, "docs/conventions.md"), `${DOC}\n## Naming\nSnake case.\n`)
    const result = await runCli(root, ["audit"])
    await expect(result.stdout).toMatchFileSnapshot("../goldens/audit/terminal.txt")
  })
})

function mode(root: string, value: "always" | "never") {
  return writeFile(path.join(root, "scripts/mode"), value)
}
