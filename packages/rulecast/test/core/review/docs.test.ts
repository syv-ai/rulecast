import { readFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import path from "node:path"
import { expect, test } from "vitest"
import { stringify } from "yaml"

import { compile } from "../../../src/core/compile/project"
import { createRegistry } from "../../../src/core/detection/registry"
import { fetchingRepos } from "../../../src/core/repos/provider"
import { type DocSkip, docSkip, isDoc, listDocUnits } from "../../../src/core/review/docs"
import { builtinDetectors } from "../../../src/detectors"
import { createRepo } from "../../helpers/git"
import { TEST_HOME } from "../../helpers/home"
import { createProject } from "../../helpers/project"

const registry = createRegistry([...builtinDetectors])
const none: DocSkip = { paths: new Set(), cited: new Map() }
const config = (extra: Record<string, unknown> = {}) => stringify({ repos: [{ repo: "local", rules: [] }], ...extra })
const touch = (id: string, ...context: string[]) => ({ id, name: id, context })

const TIMES = [
  "# Guide",
  "",
  "## Times",
  "Store times as UTC ISO strings.",
  "",
  "### Storage",
  "In the times table.",
  "",
].join("\n")

test("a doc is the README, the agent doc, the contributing guide, anything under docs/ and decision records", () => {
  // Each kind agents/CONVENTIONS.md tells the setup interview to skim.
  const skim = readFileSync(new URL("../../../../../agents/CONVENTIONS.md", import.meta.url), "utf8")
  expect(skim).toContain(
    "`README`, `AGENTS.md` or `CLAUDE.md`, `CONTRIBUTING`, anything under `docs/`, decision records",
  )
  for (const file of [
    "README.md",
    "packages/a/README.md",
    "AGENTS.md",
    "CLAUDE.md",
    "CONTRIBUTING.md",
    "docs/guide/errors.md",
    "adr/0001-x.md",
    "doc/decisions/0002-y.md",
  ]) {
    expect(isDoc(file), file).toBe(true)
  }
  // A guide named agents.md is not the agent doc; a dot-directory is tool configuration.
  for (const file of [
    "src/app.md",
    "README.rst",
    "docs/diagram.png",
    "CHANGELOG.md",
    "guides/agents.md",
    ".changeset/README.md",
    ".github/docs/x.md",
  ]) {
    expect(isDoc(file), file).toBe(false)
  }
})

test("a unit is a heading's own text; empty headings and fenced headings make none", async () => {
  const root = await createRepo({
    "docs/guide.md": ["Intro line.", "", "# Guide", "", "## Fences", "```md", "# not a heading", "```", ""].join("\n"),
  })
  expect(await listDocUnits(root, none)).toEqual([
    { path: "docs/guide.md", heading: [], line: 1, text: "Intro line." },
    { path: "docs/guide.md", heading: ["Guide", "Fences"], line: 5, text: "## Fences\n```md\n# not a heading\n```" },
  ])
})

test("gitignored docs and docs gone from the disk are not listed", async () => {
  const root = await createRepo({
    ".gitignore": "docs/plans/\n",
    "docs/plans/x.md": "# Plan\nSecret.\n",
    "docs/a.md": "# A\nKept.\n",
    "docs/b.md": "# B\nGone.\n",
  })
  await rm(path.join(root, "docs/b.md"))
  expect((await listDocUnits(root, none)).map((unit) => unit.path)).toEqual(["docs/a.md"])
})

test("a section a rule cites is skipped with its subsections; a nested project's citation is its own path", async () => {
  const root = await createRepo({
    "docs/guide.md": TIMES,
    ".rulecast-config.yaml": config({ repos: [{ repo: "local", rules: [touch("times", "@docs/guide.md#times")] }] }),
    "pkg/docs/guide.md": TIMES.replace("UTC ISO strings", "UTC epoch seconds").replace("times table", "events table"),
    "pkg/.rulecast-config.yaml": config({
      repos: [{ repo: "local", rules: [touch("storage", "@docs/guide.md#storage")] }],
    }),
  })
  const projects = await Promise.all(
    [root, path.join(root, "pkg")].map((dir) => compile({ root: dir, registry, repos: fetchingRepos(TEST_HOME) })),
  )
  const units = await listDocUnits(root, docSkip(root, projects))
  expect(units.map((unit) => `${unit.path} ${unit.heading.join(" > ")}`)).toEqual(["pkg/docs/guide.md Guide > Times"])
})

test("the conventions doc is audit's: a conventions folder is skipped whole, its declined.md too", async () => {
  const root = await createRepo({
    "docs/conventions/errors.md": "# Errors\nRaise domain errors.\n",
    "docs/conventions/declined.md": "# Declined\nTabs.\n",
    "docs/other.md": "# Other\nKept.\n",
    ".rulecast-config.yaml": config({ conventions: "docs/conventions" }),
  })
  const project = await compile({ root, registry, repos: fetchingRepos(TEST_HOME) })
  expect((await listDocUnits(root, docSkip(root, [project]))).map((unit) => unit.path)).toEqual(["docs/other.md"])
})

test("outside git, every doc but those in dot-directories and node_modules", async () => {
  const root = await createProject({
    "README.md": "# R\nHello.\n",
    "node_modules/x/README.md": "# X\nNo.\n",
    ".claude/docs/a.md": "# A\nNo.\n",
  })
  expect((await listDocUnits(root, none)).map((unit) => unit.path)).toEqual(["README.md"])
})

test("front matter is not a heading or a unit", async () => {
  const root = await createRepo({
    "docs/page.mdx": [
      "---",
      "title: Page",
      "description: What it is.",
      "---",
      "",
      "## Where it sits",
      "Between the agent and its tools.",
      "",
    ].join("\n"),
  })
  expect(await listDocUnits(root, none)).toEqual([
    {
      path: "docs/page.mdx",
      heading: ["Where it sits"],
      line: 6,
      text: "## Where it sits\nBetween the agent and its tools.",
    },
  ])
})

test("a cited section's mirror elsewhere is covered too: the same text, the same convention", async () => {
  const root = await createRepo({ "README.md": TIMES, "packages/x/README.md": TIMES })
  const skip: DocSkip = { paths: new Set(), cited: new Map([["README.md", ["times"]]]) }
  expect((await listDocUnits(root, skip)).map((unit) => `${unit.path} ${unit.heading.at(-1)}`)).toEqual([])
})
