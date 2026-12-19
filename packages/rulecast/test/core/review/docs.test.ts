import { rm } from "node:fs/promises"
import path from "node:path"
import { expect, test } from "vitest"
import { stringify } from "yaml"

import { compile } from "../../../src/core/compile/project"
import { createRegistry } from "../../../src/core/detection/registry"
import { fetchingRepos } from "../../../src/core/repos/provider"
import { type DocScope, docScope, isDoc, listDocUnits } from "../../../src/core/review/docs"
import { builtinDetectors } from "../../../src/detectors"
import { createRepo } from "../../helpers/git"
import { TEST_HOME } from "../../helpers/home"
import { createProject } from "../../helpers/project"

const registry = createRegistry([...builtinDetectors])
/** A workspace of one config at the top, nothing listed and nothing skipped. */
const top = (extra: string[] = []): DocScope => ({
  roots: new Set([""]),
  extra: new Set(extra),
  skipped: new Set(),
  cited: new Map(),
})
const config = (extra: Record<string, unknown> = {}) => stringify({ repos: [{ repo: "local", rules: [] }], ...extra })
const touch = (id: string, ...context: string[]) => ({ id, name: id, context })
const compiled = (dirs: string[]) =>
  Promise.all(dirs.map((dir) => compile({ root: dir, registry, repos: fetchingRepos(TEST_HOME) })))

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

test("a doc is where conventions live: the agent doc, the contributing guide, a config root's README, decision records", () => {
  const scope: DocScope = { ...top(), roots: new Set(["", "packages/a"]) }
  for (const file of [
    "README.md",
    "packages/a/README.md",
    "AGENTS.md",
    "packages/b/CLAUDE.md",
    "CONTRIBUTING.md",
    "adr/0001-x.md",
    "doc/decisions/0002-y.md",
  ]) {
    expect(isDoc(file, scope), file).toBe(true)
  }
  // A README below a config root (a test fixture's, a package's without a config), docs/ in
  // general, a guide named agents.md, and a dot-directory are not where conventions live.
  for (const file of [
    "packages/b/README.md",
    "test/payloads/README.md",
    "docs/guide/errors.md",
    "docs/evidence/2026-09-22-trial.md",
    "src/app.md",
    "README.rst",
    "CHANGELOG.md",
    "guides/agents.md",
    ".changeset/README.md",
    ".github/CONTRIBUTING.md",
  ]) {
    expect(isDoc(file, scope), file).toBe(false)
  }
})

test("a config lists more docs, files or folders, relative to itself", async () => {
  const root = await createRepo({
    ".rulecast-config.yaml": config({ review_docs: ["docs/architecture.md", "docs/guides"] }),
    "docs/architecture.md": "# Architecture\nThe core is agent-neutral.\n",
    "docs/guides/testing.md": "# Testing\nTests mirror src.\n",
    "docs/evidence/trial.md": "# Trial\nWhat happened.\n",
    "pkg/.rulecast-config.yaml": config({ review_docs: ["notes.md"] }),
    "pkg/notes.md": "# Notes\nPackage conventions.\n",
    "pkg/README.md": "# Pkg\nA package.\n",
  })
  const scope = docScope(root, await compiled([root, path.join(root, "pkg")]))
  expect((await listDocUnits(root, scope)).map((unit) => unit.path)).toEqual([
    "docs/architecture.md",
    "docs/guides/testing.md",
    "pkg/README.md",
    "pkg/notes.md",
  ])
})

test("a unit is a heading's own text; empty headings and fenced headings make none", async () => {
  const root = await createRepo({
    "AGENTS.md": ["Intro line.", "", "# Guide", "", "## Fences", "```md", "# not a heading", "```", ""].join("\n"),
  })
  expect(await listDocUnits(root, top())).toEqual([
    { path: "AGENTS.md", heading: [], line: 1, text: "Intro line." },
    { path: "AGENTS.md", heading: ["Guide", "Fences"], line: 5, text: "## Fences\n```md\n# not a heading\n```" },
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
  expect((await listDocUnits(root, top(["docs"]))).map((unit) => unit.path)).toEqual(["docs/a.md"])
})

test("a section a rule cites is skipped with its subsections; a nested project's citation is its own path", async () => {
  const root = await createRepo({
    "docs/guide.md": TIMES,
    ".rulecast-config.yaml": config({
      review_docs: ["docs"],
      repos: [{ repo: "local", rules: [touch("times", "@docs/guide.md#times")] }],
    }),
    "pkg/docs/guide.md": TIMES.replace("UTC ISO strings", "UTC epoch seconds").replace("times table", "events table"),
    "pkg/.rulecast-config.yaml": config({
      review_docs: ["docs"],
      repos: [{ repo: "local", rules: [touch("storage", "@docs/guide.md#storage")] }],
    }),
  })
  const units = await listDocUnits(root, docScope(root, await compiled([root, path.join(root, "pkg")])))
  expect(units.map((unit) => `${unit.path} ${unit.heading.join(" > ")}`)).toEqual(["pkg/docs/guide.md Guide > Times"])
})

test("the conventions doc is audit's: a conventions folder is skipped whole, its declined.md too, even when listed", async () => {
  const root = await createRepo({
    "docs/conventions/errors.md": "# Errors\nRaise domain errors.\n",
    "docs/conventions/declined.md": "# Declined\nTabs.\n",
    "docs/other.md": "# Other\nKept.\n",
    ".rulecast-config.yaml": config({ conventions: "docs/conventions", review_docs: ["docs"] }),
  })
  const scope = docScope(root, await compiled([root]))
  expect((await listDocUnits(root, scope)).map((unit) => unit.path)).toEqual(["docs/other.md"])
})

test("outside git, every doc but those in dot-directories and node_modules", async () => {
  const root = await createProject({
    "README.md": "# R\nHello.\n",
    "node_modules/x/README.md": "# X\nNo.\n",
    ".claude/AGENTS.md": "# A\nNo.\n",
  })
  expect((await listDocUnits(root, top())).map((unit) => unit.path)).toEqual(["README.md"])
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
  expect(await listDocUnits(root, top(["docs/page.mdx"]))).toEqual([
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
  const scope: DocScope = { ...top(), roots: new Set(["", "packages/x"]), cited: new Map([["README.md", ["times"]]]) }
  expect((await listDocUnits(root, scope)).map((unit) => `${unit.path} ${unit.heading.at(-1)}`)).toEqual([])
})
