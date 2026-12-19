import { writeFile } from "node:fs/promises"
import path from "node:path"
import { describe, expect, test } from "vitest"

import { runCli } from "../helpers/cli"
import { localConfig } from "../helpers/config"
import { createFixture } from "../helpers/fixture"
import { createProject } from "../helpers/project"
import { createRuleRepo } from "../helpers/rule-repo"

const HTTP_DOC = "# HTTP\n\n## Errors\nRaise domain exceptions.\n"

const MANIFEST = [
  "- id: demo/http",
  "  name: No HTTPException",
  "  files: \\.py$",
  "  detect:",
  "    regex: { pattern: 'HTTPException' }",
  '  message: "{{file}}:{{line}} uses HTTPException."',
  '  context: ["@docs/http.md#errors"]',
  "",
].join("\n")

const BROKEN_RULE = ["- id: demo/bad", "  name: Bad", "  detect: { path: {} }", '  message: "{{nope}}"', ""].join("\n")

const validate = (cwd: string, ...files: string[]) => runCli(cwd, ["validate", ...files])

describe("rulecast validate", () => {
  test("validates the project config", async () => {
    const root = await createFixture()
    expect(await validate(root)).toEqual({
      code: 0,
      stdout: ".rulecast-config.yaml: 3 rules valid (2 detector, 1 guidance)\n",
      stderr: "",
      warmed: [],
    })
  })

  test("prints each diagnostic and exits 2", async () => {
    const root = await createProject({
      ".rulecast-config.yaml": localConfig([{ id: "broken", name: "Broken", detect: { nope: {} }, message: "m" }]),
    })
    expect(await validate(root)).toMatchObject({
      code: 2,
      stdout: '.rulecast-config.yaml (broken): unknown detector "nope"\n',
    })
  })

  test("an llm rule with no model, in a config without llm.model, is an error naming both fixes", async () => {
    const llmRule = { id: "thin", name: "Thin", detect: { llm: { question: "Is it thin?" } }, message: "m" }
    const root = await createProject({ ".rulecast-config.yaml": localConfig([llmRule]) })
    expect(await validate(root)).toMatchObject({
      code: 2,
      stdout: ".rulecast-config.yaml (thin): names no model: add model to the rule, or llm.model to the config\n",
    })
    await writeFile(path.join(root, ".rulecast-config.yaml"), `llm:\n  model: haiku\n${localConfig([llmRule])}`)
    expect(await validate(root)).toMatchObject({ code: 0 })
  })

  test("a conventions path that does not exist yet is a warning, not an error", async () => {
    const root = await createProject({ ".rulecast-config.yaml": `conventions: docs/conventions/\n${localConfig([])}` })
    const result = await validate(root)
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("warning: .rulecast-config.yaml: conventions: docs/conventions/ does not exist yet")
  })

  test("a not_checked entry is checked like a rule's context: a missing file or section is reported", async () => {
    const doc = "# Conventions\n\n## Reviews\nEvery change gets a review.\n"
    const entry = (context: string) => ({ not_checked: [{ context, reason: "about how to work" }] })
    const root = await createProject({
      "docs/conventions.md": doc,
      ".rulecast-config.yaml": localConfig([], entry("@docs/conventions.md#reviews")),
    })
    expect(await validate(root)).toMatchObject({ code: 0, stdout: ".rulecast-config.yaml: 0 rules valid\n" })
    // A broken entry keeps no rule from running, so it is a warning: hooks carry on, validate says it.
    await writeFile(path.join(root, ".rulecast-config.yaml"), localConfig([], entry("@docs/conventions.md#review")))
    const renamed = await validate(root)
    expect(renamed.code).toBe(0)
    expect(renamed.stdout).toContain(
      'warning: .rulecast-config.yaml: not_checked[0]: anchor "#review" not found in docs/conventions.md',
    )
    await writeFile(path.join(root, ".rulecast-config.yaml"), localConfig([], entry("@docs/gone.md#reviews")))
    expect((await validate(root)).stdout).toContain(
      "warning: .rulecast-config.yaml: not_checked[0]: referenced file not found: docs/gone.md",
    )
    await writeFile(path.join(root, ".rulecast-config.yaml"), localConfig([], entry("docs/conventions.md")))
    expect((await validate(root)).stdout).toContain(
      'not_checked[0]: reference "docs/conventions.md" must start with "@"',
    )
  })

  test("a malformed not_checked entry is a warning: the rest of the config loads and its rules run", async () => {
    // An entry no rule depends on must not switch rules off: a typo'd key used to stop the whole config.
    const doc = "# Conventions\n\n## Reviews\nEvery change gets a review.\n"
    const rule = { id: "a", name: "A", detect: { regex: { pattern: "x" } }, message: "m" }
    const root = await createProject({
      "docs/conventions.md": doc,
      ".rulecast-config.yaml": localConfig([rule], {
        not_checked: [{ context: "@docs/conventions.md#reviews", why: "about how to work" }],
      }),
    })
    const result = await validate(root)
    expect(result.code).toBe(0)
    expect(result.stdout).toContain(
      'warning: .rulecast-config.yaml: not_checked[0]: unknown key "why" (did you mean "reason"?); not_checked[0].reason: required\n',
    )
    expect(result.stdout).toContain(".rulecast-config.yaml: 1 rule valid")
  })

  test("a not_checked warning names the entry by its place in the file, not among the entries that parsed", async () => {
    // With entry 0 malformed, the broken section in entry 1 used to be reported as not_checked[0].
    const doc = "# Conventions\n\n## Reviews\nEvery change gets a review.\n"
    const root = await createProject({
      "docs/conventions.md": doc,
      ".rulecast-config.yaml": localConfig([], {
        not_checked: [
          { context: "@docs/conventions.md#reviews", why: "about how to work" },
          { context: "@docs/conventions.md#review", reason: "about how to work" },
        ],
      }),
    })
    const { stdout } = await validate(root)
    expect(stdout).toContain('not_checked[0]: unknown key "why"')
    expect(stdout).toContain('not_checked[1]: anchor "#review" not found in docs/conventions.md')
    expect(stdout.match(/not_checked\[0\]: /g)).toHaveLength(1)
  })

  test("validates a rule repo's manifest, resolving references against its directory", async () => {
    const root = await createProject({ ".rulecast-rules.yaml": MANIFEST, "docs/http.md": HTTP_DOC })
    expect(await validate(root)).toMatchObject({ code: 0, stdout: ".rulecast-rules.yaml: 1 rule valid (1 detector)\n" })
    await writeFile(path.join(root, ".rulecast-rules.yaml"), MANIFEST + BROKEN_RULE)
    expect(await validate(root)).toMatchObject({
      code: 2,
      stdout: '.rulecast-rules.yaml (demo/bad): unknown template variable "nope"\n',
    })
  })

  test("takes files by name, and validates both files at the root without arguments", async () => {
    const nested = await createProject({ "rules/.rulecast-rules.yaml": MANIFEST, "rules/docs/http.md": HTTP_DOC })
    expect(await validate(nested, "rules/.rulecast-rules.yaml")).toMatchObject({
      code: 0,
      stdout: "rules/.rulecast-rules.yaml: 1 rule valid (1 detector)\n",
    })
    const both = await createProject({
      ".rulecast-config.yaml": localConfig([]),
      ".rulecast-rules.yaml": MANIFEST,
      "docs/http.md": HTTP_DOC,
    })
    expect(await validate(both)).toMatchObject({
      code: 0,
      stdout: ".rulecast-config.yaml: 0 rules valid\n.rulecast-rules.yaml: 1 rule valid (1 detector)\n",
    })
  })

  test("a branch-like rev is a warning, not a failure", async () => {
    const url = await createRuleRepo([
      { tag: "stable", files: { ".rulecast-rules.yaml": MANIFEST, "docs/http.md": HTTP_DOC } },
    ])
    const root = await createProject({
      ".rulecast-config.yaml": `repos:\n  - repo: ${url}\n    rev: stable\n    rules:\n      - id: demo/http\n`,
    })
    expect(await validate(root)).toMatchObject({
      code: 0,
      stdout: [
        `.rulecast-config.yaml: warning: ${url}@stable: rev "stable" looks like a branch: pin a tag or a full commit SHA`,
        ".rulecast-config.yaml: 1 rule valid (1 detector)",
        "",
      ].join("\n"),
    })
  })

  test("any file name, told apart by what it holds", async () => {
    const root = await createProject({
      "scratch/rules.yaml": MANIFEST,
      "scratch/docs/http.md": HTTP_DOC,
      "scratch/config.yaml": localConfig([]),
      "scratch/bad.yaml": MANIFEST + BROKEN_RULE,
    })
    expect(await validate(root, "scratch/rules.yaml")).toMatchObject({
      code: 0,
      stdout: "scratch/rules.yaml: 1 rule valid (1 detector)\n",
    })
    expect(await validate(root, "scratch/config.yaml")).toMatchObject({
      code: 0,
      stdout: "scratch/config.yaml: 0 rules valid\n",
    })
    expect(await validate(root, "scratch/bad.yaml")).toMatchObject({
      code: 2,
      stdout: 'scratch/bad.yaml (demo/bad): unknown template variable "nope"\n',
    })
  })

  test("a file that is neither a config nor a manifest says what each looks like", async () => {
    const root = await createProject({ "README.md": "# hello\n", "notes.yaml": "title: x\n", "broken.yaml": "a: [\n" })
    for (const file of ["README.md", "notes.yaml"]) {
      const result = await validate(root, file)
      expect(result.code).toBe(2)
      expect(result.stderr).toContain(`${file}: neither a config (repos:) nor a manifest (a list of rules)`)
    }
    const broken = await validate(root, "broken.yaml")
    expect(broken.code).toBe(2)
    expect(broken.stdout).toContain("broken.yaml: broken.yaml:")
  })

  test("empty directories are errors", async () => {
    const root = await createProject({ "README.md": "" })
    const empty = await validate(root)
    expect(empty.code).toBe(2)
    expect(empty.stderr).toContain("nothing to validate: no .rulecast-config.yaml or .rulecast-rules.yaml")
  })
})

describe("rulecast validate: tool rules", () => {
  test("names a hook rule whose id the project's .pre-commit-config.yaml does not declare", async () => {
    const root = await createProject({
      ".pre-commit-config.yaml": "repos:\n  - repo: local\n    hooks:\n      - id: lint\n        entry: ./lint.sh\n",
      ".rulecast-config.yaml": localConfig([
        { id: "lint", name: "Lint", detect: { hook: { "pre-commit": "lint" } }, message: "{{message}}" },
        { id: "types", name: "Types", detect: { hook: { "pre-commit": "mypy" } }, message: "{{message}}" },
      ]),
    })
    expect(await validate(root)).toMatchObject({
      code: 2,
      stdout: '.rulecast-config.yaml (types): no hook with id "mypy" in .pre-commit-config.yaml\n',
    })
  })

  test("a hook rule whose hook manager has no config here says so, once per rule (#87)", async () => {
    // A repository that moved from pre-commit to another hook manager keeps its hook rules.
    const root = await createProject({
      "hk.pkl": 'amends "package://github.com/jdx/hk/releases/download/v1.0.0/hk@1.0.0#/Config.pkl"\n',
      ".rulecast-config.yaml": localConfig([
        { id: "types", name: "Types", detect: { hook: { "pre-commit": "mypy" } }, message: "{{message}}" },
        { id: "lint", name: "Lint", detect: { hook: { lefthook: "pre-commit/lint" } }, message: "{{message}}" },
      ]),
    })
    const result = await validate(root)
    expect(result.code).toBe(2)
    expect(result.stdout).toContain(
      ".rulecast-config.yaml (types): no .pre-commit-config.yaml in the repository, so pre-commit is not set up here",
    )
    expect(result.stdout).toContain(
      ".rulecast-config.yaml (lint): no lefthook.yml in the repository, so lefthook is not set up here",
    )
  })

  test("names a lines pattern that does not compile", async () => {
    const root = await createProject({
      ".rulecast-config.yaml": localConfig([
        {
          id: "p",
          name: "P",
          detect: { command: { run: ["./x"], output: { lines: { pattern: "(?<file>[a-" } } } },
          message: "m",
        },
      ]),
    })
    const result = await validate(root)
    expect(result.code).toBe(2)
    expect(result.stdout).toContain("(p): detect.command.output")
    expect(result.stdout).toContain("does not compile")
  })
})
