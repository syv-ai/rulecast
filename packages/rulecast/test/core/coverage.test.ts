import path from "node:path"
import { describe, expect, test } from "vitest"
import { stringify } from "yaml"

import { compile } from "../../src/core/compile/project"
import { coverage } from "../../src/core/coverage"
import { createRegistry } from "../../src/core/detection/registry"
import { fetchingRepos } from "../../src/core/repos/provider"
import { builtinDetectors } from "../../src/detectors"
import { createRepo } from "../helpers/git"
import { TEST_HOME } from "../helpers/home"

const registry = createRegistry([...builtinDetectors])

const DOC = [
  "# Conventions",
  "",
  "## Errors",
  "Raise domain errors.",
  "",
  "### Retries",
  "Retry idempotent calls only.",
  "",
  "## Logging",
  "Use the logger.",
  "",
  "## Naming",
  "Snake case.",
  "",
].join("\n")

const touch = (id: string, ...context: string[]) => ({ id, name: id, context })

async function covered(config: Record<string, unknown>, files: Record<string, string> = {}, dir = "") {
  const root = await createRepo({
    "docs/conventions.md": DOC,
    ...files,
    [path.posix.join(dir, ".rulecast-config.yaml")]: stringify({ repos: [{ repo: "local", rules: [] }], ...config }),
  })
  const project = await compile({ root: path.join(root, dir), registry, repos: fetchingRepos(TEST_HOME) })
  return coverage(project)
}

const rules = (...list: unknown[]) => ({ repos: [{ repo: "local", rules: list }] })

const table = (result: Awaited<ReturnType<typeof coverage>>) =>
  Object.fromEntries(result.sections.map((section) => [section.slug, section.coveredBy]))

describe("coverage", () => {
  test("a section cited by a rule is covered, its child too, and the parent heading", async () => {
    const result = await covered({
      conventions: "docs/conventions.md",
      ...rules(touch("errors", "@docs/conventions.md#errors")),
    })
    expect(result.state).toBe("own")
    expect(table(result)).toEqual({
      conventions: ["errors"],
      errors: ["errors"],
      retries: ["errors"],
      logging: [],
      naming: [],
    })
  })

  test("citing a child covers its parent section", async () => {
    const result = await covered({
      conventions: "docs/conventions.md",
      ...rules(touch("retries", "@docs/conventions.md#retries")),
    })
    expect(table(result).errors).toEqual(["retries"])
    expect(table(result).logging).toEqual([])
  })

  test("an anchorless citation covers the whole file", async () => {
    const result = await covered({ conventions: "docs/conventions.md", ...rules(touch("all", "@docs/conventions.md")) })
    expect(Object.values(table(result)).every((by) => by.length === 1 && by[0] === "all")).toBe(true)
  })

  test("a section only a candidate cites is covered by a candidate, not enforced (D38)", async () => {
    const candidate = (id: string, cites: string) => ({
      ...touch(id, cites),
      severity: "candidate",
      files: "\\.py$",
      detect: { regex: { pattern: "print\\(" } },
      message: "m",
    })
    const result = await covered({
      conventions: "docs/conventions.md",
      ...rules(
        candidate("draft", "@docs/conventions.md#logging"),
        touch("errors", "@docs/conventions.md#errors"),
        candidate("both", "@docs/conventions.md#errors"),
      ),
    })
    const states = Object.fromEntries(result.sections.map((section) => [section.slug, section.state]))
    expect(states).toEqual({
      conventions: "covered",
      errors: "covered",
      retries: "covered",
      logging: "candidate",
      naming: "uncovered",
    })
    expect(table(result).logging).toEqual(["draft"])
  })

  test("not_checked covers", async () => {
    const result = await covered({
      conventions: "docs/conventions.md",
      not_checked: [{ context: "@docs/conventions.md#naming", reason: "style taste" }],
    })
    expect(table(result).naming).toEqual(["not_checked"])
    expect(table(result).logging).toEqual([])
  })

  test("duplicate slugs are separate sections", async () => {
    const result = await covered(
      { conventions: "docs/dup.md", ...rules(touch("first", "@docs/dup.md#x")) },
      { "docs/dup.md": "## X\none\n\n## X\ntwo\n" },
    )
    expect(table(result)).toEqual({ x: ["first"], "x-1": [] })
  })

  test("a conventions folder scans every markdown file, leaving out declined.md", async () => {
    const result = await covered(
      { conventions: "docs/conventions/" },
      {
        "docs/conventions/api.md": "## Errors\nRaise.\n",
        "docs/conventions/style/names.md": "## Naming\nSnake.\n",
        "docs/conventions/declined.md": "## Tabs\nDeclined: we use spaces.\n",
      },
    )
    expect(result.sections.map((section) => `${section.file}#${section.slug}`)).toEqual([
      "docs/conventions/api.md#errors",
      "docs/conventions/style/names.md#naming",
    ])
  })

  test("a package config inheriting conventions reports inherited and names the declaring config", async () => {
    const result = await covered(
      {},
      { ".rulecast-config.yaml": stringify({ repos: [], conventions: "docs/conventions.md" }) },
      "packages/api",
    )
    expect(result).toEqual({ state: "inherited", path: null, declaredBy: ".rulecast-config.yaml", sections: [] })
  })

  test("no conventions key anywhere: state none", async () => {
    expect(await covered({})).toEqual({ state: "none", path: null, declaredBy: null, sections: [] })
  })
})
