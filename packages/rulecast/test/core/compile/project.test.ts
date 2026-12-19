import path from "node:path"
import { describe, expect, test } from "vitest"
import { stringify } from "yaml"
import { z } from "zod"
import { compile, compileManifest } from "../../../src/core/compile/project"
import { createRegistry } from "../../../src/core/detection/registry"
import { repoDir, repoLabel } from "../../../src/core/repos/layout"
import { cachedRepos, fetchingRepos } from "../../../src/core/repos/provider"
import type { Detector } from "../../../src/core/types"
import { requiresNewerMessage } from "../../../src/core/version"
import { builtinDetectors } from "../../../src/detectors"
import { TEST_HOME } from "../../helpers/home"
import { createProject } from "../../helpers/project"
import { createRuleRepo } from "../../helpers/rule-repo"

const fake: Detector<{ capture?: string; slow?: boolean }> = {
  kind: "fake",
  schema: z.object({ capture: z.string().optional(), slow: z.boolean().optional() }).strict(),
  captures: (config) => (config.capture ? [config.capture] : []),
  events: (config) => (config.slow ? ["verify"] : ["edit", "verify"]),
  run: async () => ({ findings: [], errors: [] }),
}

/** Like `fake`, but able to judge a file it is handed: enough for refuse_write to be allowed. */
const guarding: Detector<Record<string, never>> = {
  kind: "guarding",
  schema: z.object({}).strict(),
  captures: () => [],
  events: () => ["edit", "verify"],
  guards: true,
  run: async () => ({ findings: [], errors: [] }),
}

/** Guards, but its match is the whole file (like `path`): nothing in it can be counted. */
const whole: Detector<Record<string, never>> = { ...guarding, kind: "whole", wholeFile: true }

const registry = createRegistry([fake, guarding, whole])

const conventions = "# API\n\n## Errors\nMap them.\n"

/** A project with `config` as its .rulecast-config.yaml. */
async function compileConfig(config: unknown, files: Record<string, string> = {}, fetch = true) {
  const root = await createProject({ "docs/api.md": conventions, ...files, ".rulecast-config.yaml": stringify(config) })
  const repos = fetch ? fetchingRepos(TEST_HOME) : cachedRepos(TEST_HOME)
  return compile({ root, registry, repos })
}

const local = (...rules: unknown[]) => ({ repos: [{ repo: "local", rules }] })

const detectRule = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Rule ${id}`,
  detect: { fake: {} },
  message: "{{file}}:{{line}}",
  ...extra,
})

const touchRule = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Rule ${id}`,
  stages: ["touch"],
  context: ["@docs/api.md"],
  ...extra,
})

/** A rule repo whose manifest has two rules and the doc they reference. */
function packageRepo() {
  return createRuleRepo([
    {
      tag: "v1.0.0",
      files: {
        ".rulecast-rules.yaml": stringify([
          {
            id: "python/no-print",
            name: "No print",
            description: "Use the logger.",
            files: "\\.py$",
            detect: { fake: { capture: "CALL" } },
            message: "{{file}}:{{line}} {{CALL}}",
            context: ["@packages/python/logging.md#printing"],
          },
          {
            id: "generated-code",
            name: "Generated code",
            files: "\\.gen\\.ts$",
            severity: "warning",
            detect: { fake: {} },
            message: "m",
          },
        ]),
        "packages/python/logging.md": "# Logging\n\n## Printing\nUse the logger.\n",
      },
    },
  ])
}

describe("compile: local rules", () => {
  test("compiles a local rule with defaults", async () => {
    const project = await compileConfig(
      local(
        detectRule("api/a", {
          files: "^src/",
          types: ["tsx"],
          exclude: "\\.test\\.tsx$",
          detect: { fake: { capture: "NAMES" } },
          message: "{{file}}:{{line}} {{NAMES}}",
          context: ["@docs/api.md#errors", { path: "@docs/api.md", mode: "read" }],
        }),
      ),
    )
    expect(project.diagnostics).toEqual([])
    const [rule] = project.rules
    expect(rule).toMatchObject({
      id: "api/a",
      name: "Rule api/a",
      description: null,
      source: "local",
      severity: "error",
      stages: ["edit", "verify"],
      message: "{{file}}:{{line}} {{NAMES}}",
      detector: { kind: "fake", config: { capture: "NAMES" }, captures: ["NAMES"] },
      context: [
        { ref: "docs/api.md#errors", path: "docs/api.md", anchor: "errors", mode: "inject" },
        { ref: "docs/api.md", path: "docs/api.md", anchor: null, mode: "read" },
      ],
    })
    expect(rule!.matches("src/components/Card.tsx")).toBe(true)
    expect(rule!.matches("src/components/Card.test.tsx")).toBe(false)
    expect(rule!.matches("src/components/card.ts")).toBe(false)
    expect(rule!.matches("lib/Card.tsx")).toBe(false)
  })

  test("the global files and exclude apply before a rule's own", async () => {
    const project = await compileConfig({ ...local(detectRule("a")), exclude: "^vendor/" })
    expect(project.rules[0]!.matches("app/x.py")).toBe(true)
    expect(project.rules[0]!.matches("vendor/x.py")).toBe(false)
  })

  test("stages come from the rule, then default_stages, then the detector or [touch]", async () => {
    const project = await compileConfig(
      local(
        detectRule("own", { stages: ["verify"] }),
        detectRule("detector", { detect: { fake: { slow: true } } }),
        touchRule("touch", { stages: undefined }),
      ),
    )
    expect(project.diagnostics).toEqual([])
    expect(project.rules.map((rule) => [rule.id, rule.stages])).toEqual([
      ["own", ["verify"]],
      ["detector", ["verify"]],
      ["touch", ["touch"]],
    ])
    const defaults = await compileConfig({ ...local(detectRule("a"), touchRule("b")), default_stages: ["edit"] })
    expect(defaults.rules.map((rule) => [rule.id, rule.stages])).toEqual([
      ["a", ["edit"]],
      ["b", ["touch"]],
    ])
  })

  test("touch rules need context and no detector", async () => {
    const project = await compileConfig(local(touchRule("ok"), touchRule("bad", { context: undefined })))
    expect(project.rules.map((rule) => rule.id)).toEqual(["ok"])
    expect(project.rules[0]!.detector).toBeNull()
    expect(project.diagnostics).toEqual([
      {
        source: ".rulecast-config.yaml",
        rule: "bad",
        message: "rules without detect need context",
        level: "error",
        stages: ["touch"],
      },
    ])
  })

  test("scope defaults to instance and container is carried through", async () => {
    const project = await compileConfig(
      local(
        detectRule("plain"),
        detectRule("wide", { scope: "container" }),
        detectRule("narrow", { scope: "instance" }),
        detectRule("kept", { scope: "removed", detect: { guarding: {} } }),
      ),
    )
    expect(project.diagnostics).toEqual([])
    expect(project.rules.map((rule) => [rule.id, rule.scope])).toEqual([
      ["plain", "instance"],
      ["wide", "container"],
      ["narrow", "instance"],
      ["kept", "removed"],
    ])
  })

  test("examples compile, and absent is not the same as declared empty", async () => {
    const project = await compileConfig(
      local(
        detectRule("with", {
          examples: { good: [{ path: "a.ts", code: "fine\n" }], bad: [{ path: "a.ts", code: "bad\n" }] },
        }),
        detectRule("declared-empty", { examples: {} }),
        detectRule("without"),
      ),
    )
    expect(project.diagnostics).toEqual([])
    const [withExamples, declaredEmpty, without] = project.rules
    expect(withExamples?.examples).toEqual({
      good: [{ path: "a.ts", code: "fine\n" }],
      bad: [{ path: "a.ts", code: "bad\n" }],
      baseline: [],
    })
    expect(declaredEmpty?.examples).toEqual({ good: [], bad: [], baseline: [] })
    expect(without?.examples).toBeNull()
  })

  test("example expectations are checked against the example they pin", async () => {
    const project = await compileConfig(
      local(
        detectRule("pinned", {
          examples: {
            bad: [{ path: "a.ts", code: "bad\nbad\n", expect: { count: 2, lines: [1, 2] } }],
            baseline: [{ path: "a.ts", before: "bad\n", after: "x\nbad\n", expect: { preexisting: [2] } }],
          },
        }),
        detectRule("expect-on-good", { examples: { good: [{ path: "a.ts", code: "x", expect: { count: 1 } }] } }),
        detectRule("expect-empty", { examples: { bad: [{ path: "a.ts", code: "x", expect: {} }] } }),
        detectRule("line-past-end", {
          examples: {
            bad: [
              { path: "a.ts", code: "x\n" },
              { path: "a.ts", code: "a\nb\n", expect: { lines: [9] } },
            ],
          },
        }),
        detectRule("baseline-past-end", {
          examples: { baseline: [{ path: "a.ts", before: "x\n", after: "x\n", expect: { new: [3] } }] },
        }),
        detectRule("baseline-unmatched", {
          files: "\\.py$",
          examples: { baseline: [{ path: "a.ts", before: "", after: "", expect: {} }] },
        }),
      ),
    )
    expect(project.rules.map((rule) => rule.id)).toEqual(["pinned"])
    expect(project.rules[0]?.examples?.baseline).toEqual([
      { path: "a.ts", before: "bad\n", after: "x\nbad\n", expect: { new: [], preexisting: [2] } },
    ])
    expect(project.diagnostics.map((d) => [d.rule, d.message])).toEqual([
      ["expect-on-good", expect.stringMatching(/^examples\.good\.0: .*expect/)],
      ["expect-empty", expect.stringMatching(/^examples\.bad\.0\.expect: expect needs count or lines/)],
      ["line-past-end", "example bad[1] expects line 9; its code has 2 lines"],
      ["baseline-past-end", "example baseline[0] expects line 3; its after has 1 line"],
      ["baseline-unmatched", `example path "a.ts" does not match this rule's files`],
    ])
  })

  test("empty code is one line: a path rule's bad example reports line 1", async () => {
    const project = await compileConfig(
      local(detectRule("path-like", { examples: { bad: [{ path: "a.ts", code: "", expect: { lines: [1] } }] } })),
    )
    expect(project.diagnostics).toEqual([])
    expect(project.rules.map((rule) => rule.id)).toEqual(["path-like"])
  })

  test("a count below the number of lines it pins can never pass, and is an error", async () => {
    const project = await compileConfig(
      local(
        detectRule("too-few", {
          examples: { bad: [{ path: "a.ts", code: "a\nb\n", expect: { count: 1, lines: [1, 2] } }] },
        }),
        detectRule("one-line", { examples: { bad: [{ path: "a.ts", code: "a\n", expect: { lines: [2] } }] } }),
      ),
    )
    expect(project.rules).toEqual([])
    expect(project.diagnostics.map((d) => [d.rule, d.message])).toEqual([
      ["too-few", "example bad[0] expects 1 finding on 2 lines; a finding starts on one line"],
      ["one-line", "example bad[0] expects line 2; its code has 1 line"],
    ])
  })

  test("an unknown scope is a schema error naming the key", async () => {
    const project = await compileConfig(local(detectRule("sideways", { scope: "sideways" })))
    expect(project.rules).toEqual([])
    expect(project.diagnostics.map((d) => d.message)).toEqual([expect.stringMatching(/^scope: /)])
  })

  test("reports each rule problem as a diagnostic and excludes the rule", async () => {
    const project = await compileConfig(
      local(
        detectRule("no-message", { message: undefined }),
        detectRule("touch-with-detect", { stages: ["touch"] }),
        touchRule("no-detect-edit", { stages: ["edit"] }),
        touchRule("message-without-detect", { message: "m" }),
        detectRule("unknown-detector", { detect: { nope: {} } }),
        detectRule("bad-config", { detect: { fake: { colour: 1 } } }),
        detectRule("bad-variable", { message: "{{reason}}" }),
        detectRule("refuse-unguardable", { detect: { fake: {} }, refuse_write: true }),
        detectRule("refuse-verify-only", { detect: { guarding: {} }, refuse_write: true, stages: ["verify"] }),
        touchRule("refuse-without-detect", { refuse_write: true }),
        touchRule("scope-without-detect", { scope: "container" }),
        detectRule("removed-uncountable", { scope: "removed" }),
        detectRule("removed-whole-file", { scope: "removed", detect: { whole: {} } }),
        detectRule("removed-verify-only", { scope: "removed", detect: { guarding: {} }, stages: ["verify"] }),
        detectRule("removed-refuse", { scope: "removed", detect: { guarding: {} }, refuse_write: true }),
        touchRule("examples-without-detect", { examples: { bad: [{ path: "a.ts", code: "x" }] } }),
        detectRule("example-unmatched", { files: "\\.py$", examples: { bad: [{ path: "app/a.ts", code: "x" }] } }),
        detectRule("bad-regex", { files: "(" }),
        detectRule("bad-type", { types: ["cobol"] }),
        touchRule("missing-file", { context: ["@docs/nope.md"] }),
        touchRule("missing-anchor", { context: ["@docs/api.md#nope"] }),
        touchRule("bad-syntax", { context: ["docs/api.md"] }),
        touchRule("escapes", { context: ["@../secrets.md"] }),
        detectRule("too-new", { minimum_rulecast_version: "99.0.0" }),
        detectRule("too-new-key", { minimum_rulecast_version: "99.0.0", added_later: true }),
        { id: "no-name", stages: ["touch"], context: ["@docs/api.md"] },
        { id: "Bad Id", name: "x" },
        "not a rule",
      ),
    )
    expect(project.rules).toEqual([])
    expect(project.diagnostics.map((d) => [d.rule, d.message])).toEqual([
      ["no-message", "rules with detect need a message"],
      ["touch-with-detect", "stages [touch] never run the detector: add edit or verify, or remove detect"],
      ["no-detect-edit", "rules without detect need stages: [touch]"],
      ["message-without-detect", "message needs detect"],
      ["unknown-detector", 'unknown detector "nope"'],
      ["bad-config", 'detect.fake: unknown key "colour"'],
      ["bad-variable", 'unknown template variable "reason"'],
      ["refuse-unguardable", "refuse_write needs a detector that can judge a file before it is written; fake cannot"],
      ["refuse-verify-only", "refuse_write needs edit among the rule's stages"],
      ["refuse-without-detect", "refuse_write needs detect: there is nothing to refuse a write for"],
      ["scope-without-detect", "scope needs detect: there is nothing to classify"],
      [
        "removed-uncountable",
        "scope: removed needs a detector that reads the file's content and reports each match in it; fake cannot",
      ],
      [
        "removed-whole-file",
        "scope: removed needs a detector that reads the file's content and reports each match in it; whole cannot",
      ],
      ["removed-verify-only", "scope: removed needs edit among the rule's stages"],
      ["removed-refuse", "refuse_write cannot be combined with scope: removed: its matches are what the rule keeps"],
      ["examples-without-detect", "examples need detect: there is nothing to run them against"],
      ["example-unmatched", `example path "app/a.ts" does not match this rule's files`],
      ["bad-regex", expect.stringMatching(/^files: invalid regex: /)],
      ["bad-type", 'unknown file type "cobol"'],
      ["missing-file", "referenced file not found: docs/nope.md"],
      ["missing-anchor", 'anchor "#nope" not found in docs/api.md'],
      ["bad-syntax", 'reference "docs/api.md" must start with "@"'],
      ["escapes", 'reference "@../secrets.md" leaves its root'],
      ["too-new", requiresNewerMessage("99.0.0")],
      ["too-new-key", requiresNewerMessage("99.0.0")],
      ["no-name", "name: required"],
      ["Bad Id", "id: must be lowercase segments separated by /"],
      [null, "Expected object, received string"],
    ])
    expect(new Set(project.diagnostics.map((d) => [d.source, d.level].join(" ")))).toEqual(
      new Set([".rulecast-config.yaml error"]),
    )
  })

  test("the same identity twice excludes both", async () => {
    const project = await compileConfig(local(detectRule("dup"), detectRule("dup"), detectRule("x", { alias: "dup" })))
    expect(project.rules).toEqual([])
    expect(project.diagnostics.map((d) => d.message)).toEqual([
      'rule "dup" is configured more than once: give one an alias',
      'rule "dup" is configured more than once: give one an alias',
      'rule "dup" is configured more than once: give one an alias',
    ])
  })

  test("awaits a detector schema with an async refinement", async () => {
    const asyncProbe: Detector<{ value: string }> = {
      kind: "async-probe",
      schema: z
        .object({ value: z.string() })
        .strict()
        .superRefine(async (config, ctx) => {
          await Promise.resolve()
          if (config.value === "bad") ctx.addIssue({ code: "custom", path: ["value"], message: "value is bad" })
        }),
      captures: () => [],
      events: () => ["edit", "verify"],
      run: async () => ({ findings: [], errors: [] }),
    }
    const root = await createProject({
      ".rulecast-config.yaml": stringify(
        local(
          { id: "ok", name: "Ok", detect: { "async-probe": { value: "fine" } }, message: "{{file}}" },
          { id: "nope", name: "Nope", detect: { "async-probe": { value: "bad" } }, message: "{{file}}" },
        ),
      ),
    })
    const project = await compile({
      root,
      registry: createRegistry([asyncProbe]),
      repos: cachedRepos(TEST_HOME),
    })
    expect(project.rules.map((rule) => rule.id)).toEqual(["ok"])
    expect(project.diagnostics.map((d) => d.message)).toEqual(["detect.async-probe.value: value is bad"])
  })
})

describe("compile: the config", () => {
  test("a missing, unparseable or invalid config disables every rule", async () => {
    const missing = await compile({ root: await createProject({}), registry, repos: cachedRepos(TEST_HOME) })
    expect(missing.diagnostics).toEqual([
      {
        source: ".rulecast-config.yaml",
        rule: null,
        message: ".rulecast-config.yaml not found",
        level: "error",
        fatal: true,
      },
    ])
    const broken = await compile({
      root: await createProject({ ".rulecast-config.yaml": "repos: [" }),
      registry,
      repos: cachedRepos(TEST_HOME),
    })
    expect(broken.rules).toEqual([])
    expect(broken.diagnostics.map((d) => [d.source, d.level])).toEqual([[".rulecast-config.yaml", "error"]])
    const invalid = await compileConfig({ ...local(detectRule("a")), max_matches_per_rule: -1 })
    expect(invalid.rules).toEqual([])
    expect(invalid.diagnostics.map((d) => d.message)).toEqual([expect.stringContaining("max_matches_per_rule")])
    const camel = await compileConfig({ ...local(detectRule("a")), maxMatchesPerRule: 3 })
    expect(camel.diagnostics.map((d) => d.message)).toEqual([expect.stringContaining("maxMatchesPerRule")])
  })

  test("settings are read in snake_case", async () => {
    const project = await compileConfig({
      ...local(),
      context: { mode: "read", max_bytes: 100 },
      timeouts: { edit_deadline_ms: 20 },
      stop_gate: { max_blocks: 2 },
    })
    expect(project.diagnostics).toEqual([])
    expect(project.config).toMatchObject({
      context: { mode: "read", maxBytes: 100 },
      timeouts: { editDeadlineMs: 20, verifyMs: 60000 },
      stopGate: { maxBlocks: 2 },
    })
  })

  test("a config newer than rulecast, or a bad global regex, disables every rule", async () => {
    const tooNew = await compileConfig({ ...local(detectRule("a")), minimum_rulecast_version: "99.0.0" })
    expect(tooNew.rules).toEqual([])
    expect(tooNew.diagnostics.map((d) => d.message)).toEqual([
      // Not the literal version: `changeset version` bumps it, and a literal here fails the
      // suite inside the release job and blocks the version commit from being pushed.
      requiresNewerMessage("99.0.0"),
    ])
    const badRegex = await compileConfig({ ...local(detectRule("a")), files: "(" })
    expect(badRegex.rules).toEqual([])
    expect(badRegex.diagnostics.map((d) => d.message)).toEqual([expect.stringMatching(/^files: invalid regex: /)])
  })

  test("config data replaces the project's config file", async () => {
    const root = await createProject({ "docs/api.md": conventions })
    const project = await compile({
      root,
      registry,
      repos: cachedRepos(TEST_HOME),
      configData: local(touchRule("from-data")),
    })
    expect(project.diagnostics).toEqual([])
    expect(project.rules.map((rule) => rule.id)).toEqual(["from-data"])
  })
})

describe("compile: rule repos", () => {
  test("selects manifest rules; references resolve in the repo and carry its label", async () => {
    const url = await packageRepo()
    const project = await compileConfig({ repos: [{ repo: url, rev: "v1.0.0", rules: [{ id: "python/no-print" }] }] })
    expect(project.diagnostics).toEqual([])
    const label = repoLabel(url, "v1.0.0")
    const [rule] = project.rules
    expect(rule).toMatchObject({
      id: "python/no-print",
      name: "No print",
      description: "Use the logger.",
      source: label,
      detector: { kind: "fake", config: { capture: "CALL" }, captures: ["CALL"] },
      context: [
        {
          ref: `${label}:packages/python/logging.md#printing`,
          path: path.join(repoDir(TEST_HOME, url, "v1.0.0"), "packages/python/logging.md"),
          anchor: "printing",
          mode: "inject",
        },
      ],
    })
    expect(rule!.matches("app/x.py")).toBe(true)
  })

  test("overrides replace keys shallowly; an overridden context resolves in the project", async () => {
    const url = await packageRepo()
    const project = await compileConfig({
      repos: [
        {
          repo: url,
          rev: "v1.0.0",
          rules: [
            { id: "python/no-print", files: "^app/services/", severity: "warning", context: ["@docs/api.md#errors"] },
          ],
        },
      ],
    })
    expect(project.diagnostics).toEqual([])
    const [rule] = project.rules
    expect(rule).toMatchObject({
      severity: "warning",
      context: [{ ref: "docs/api.md#errors", path: "docs/api.md", anchor: "errors", mode: "inject" }],
    })
    expect(rule!.matches("app/services/x.py")).toBe(true)
    expect(rule!.matches("app/routes/x.py")).toBe(false)
  })

  test("an alias selects the same rule twice", async () => {
    const url = await packageRepo()
    const project = await compileConfig({
      repos: [
        {
          repo: url,
          rev: "v1.0.0",
          rules: [
            { id: "generated-code" },
            { id: "generated-code", alias: "generated-client", files: "^frontend/src/client/" },
          ],
        },
      ],
    })
    expect(project.diagnostics).toEqual([])
    expect(project.rules.map((rule) => rule.id)).toEqual(["generated-code", "generated-client"])
    expect(project.rules[1]!.matches("frontend/src/client/api.ts")).toBe(true)
    expect(project.rules[1]!.matches("src/routeTree.gen.ts")).toBe(false)
  })

  test("a repo missing from the cache disables only its rules, with a hint to install", async () => {
    const url = await packageRepo()
    const project = await compileConfig(
      { repos: [{ repo: url, rev: "v1.0.0", rules: [{ id: "python/no-print" }] }, ...local(touchRule("mine")).repos] },
      {},
      false,
    )
    expect(project.rules.map((rule) => rule.id)).toEqual(["mine"])
    expect(project.diagnostics).toEqual([
      {
        source: `${url}@v1.0.0`,
        rule: null,
        message: "not in the cache",
        level: "error",
        hint: "rulecast install",
        rules: ["python/no-print"],
      },
    ])
  })

  test("a repo entry that cannot be read names the rules it keeps from running, by alias when set", async () => {
    const url = await packageRepo()
    const project = await compileConfig(
      { repos: [{ repo: url, rev: "v1.0.0", rules: [{ id: "python/no-print" }, { id: "a", alias: "b" }] }] },
      {},
      false,
    )
    expect(project.diagnostics[0]?.rules).toEqual(["python/no-print", "b"])
  })

  test("repo entry problems are diagnostics naming the repo and rev", async () => {
    const url = await packageRepo()
    const bare = await createRuleRepo([{ tag: "v1.0.0", files: { "README.md": "no manifest\n" } }])
    const project = await compileConfig({
      repos: [
        { repo: "local", rev: "v1", rules: [touchRule("skipped")] },
        { repo: url, rules: [{ id: "python/no-print" }] },
        {
          repo: url,
          rev: "v1.0.0",
          rules: [{ id: "python/nope" }, { id: "python/no-print", colour: "red" }, { id: "generated-code" }],
        },
        { repo: bare, rev: "v1.0.0", rules: [{ id: "x" }] },
        { repo: url, rev: "v9.9.9", rules: [{ id: "python/no-print" }] },
      ],
    })
    expect(project.rules.map((rule) => rule.id)).toEqual(["generated-code"])
    expect(project.diagnostics.map((d) => [d.source, d.rule, d.message])).toEqual([
      [".rulecast-config.yaml", null, "repos[0]: local repos take no rev"],
      [".rulecast-config.yaml", null, `repos[1] ${url}: rev is required`],
      [`${url}@v1.0.0`, "python/nope", "not in the manifest"],
      [".rulecast-config.yaml", "python/no-print", 'unknown key "colour"'],
      [`${bare}@v1.0.0`, null, ".rulecast-rules.yaml not found"],
      [`${url}@v9.9.9`, null, expect.stringMatching(/^fetch failed: /)],
    ])
    expect(project.diagnostics.every((d) => d.hint === undefined)).toBe(true)
  })

  test("a manifest rule that needs a newer rulecast says so, whatever keys it uses", async () => {
    const url = await createRuleRepo([
      {
        tag: "v1.0.0",
        files: {
          ".rulecast-rules.yaml": stringify([
            detectRule("later", { minimum_rulecast_version: "99.0.0", added_later: true }),
          ]),
        },
      },
    ])
    const project = await compileConfig({ repos: [{ repo: url, rev: "v1.0.0", rules: [{ id: "later" }] }] })
    expect(project.diagnostics.map((d) => [d.source, d.rule, d.message])).toEqual([
      [`${url}@v1.0.0`, "later", requiresNewerMessage("99.0.0")],
    ])
    const dir = await createProject({
      ".rulecast-rules.yaml": stringify([
        detectRule("later", { minimum_rulecast_version: "99.0.0", added_later: true }),
      ]),
    })
    expect((await compileManifest(dir, registry)).diagnostics.map((d) => d.message)).toEqual([
      requiresNewerMessage("99.0.0"),
    ])
  })

  test("a branch-like rev is a warning, not an error", async () => {
    const url = await packageRepo()
    const project = await compileConfig({ repos: [{ repo: url, rev: "main", rules: [{ id: "generated-code" }] }] })
    expect(project.rules.map((rule) => rule.id)).toEqual(["generated-code"])
    expect(project.diagnostics).toEqual([
      {
        source: `${url}@main`,
        rule: null,
        message: 'rev "main" looks like a branch: pin a tag or a full commit SHA',
        level: "warning",
      },
    ])
  })

  describe("context_by_rule on an override of a catalog command rule", () => {
    const builtins = createRegistry([...builtinDetectors])
    async function overridden(override: Record<string, unknown>) {
      const url = await createRuleRepo([
        {
          tag: "v1.0.0",
          files: {
            ".rulecast-rules.yaml": stringify([
              {
                id: "python/x",
                name: "X",
                detect: { command: { run: ["./lint.sh"], rules: ["S110"] } },
                message: "{{message}}",
                context: ["@errors.md#swallowed"],
              },
            ]),
            "errors.md": "# E\n\n## Swallowed\nNo.\n",
          },
        },
      ])
      const root = await createProject({
        "docs/p.md": "# P\n\n## Mine\nMine.\n",
        ".rulecast-config.yaml": stringify({
          repos: [{ repo: url, rev: "v1.0.0", rules: [{ id: "python/x", ...override }] }],
        }),
      })
      return compile({ root, registry: builtins, repos: fetchingRepos(TEST_HOME) })
    }

    test("resolves in the project, while the rule's own context stays the repo's", async () => {
      const project = await overridden({ context_by_rule: { S110: "@docs/p.md#mine" } })
      expect(project.diagnostics).toEqual([])
      const rule = project.rules[0]!
      expect(rule.contextByRule.get("S110")!.map((spec) => spec.ref)).toEqual(["docs/p.md#mine"])
      expect(rule.context.map((spec) => spec.ref)).toEqual([expect.stringMatching(/@v1\.0\.0:errors\.md#swallowed$/)])
    })

    test("a missing anchor in the project is an error naming the lint rule", async () => {
      const project = await overridden({ context_by_rule: { S110: "@docs/p.md#nope" } })
      expect(project.diagnostics.map((diagnostic) => [diagnostic.rule, diagnostic.message])).toEqual([
        ["python/x", 'context_by_rule.S110: anchor "#nope" not found in docs/p.md'],
      ])
    })
  })
})

describe("compileManifest", () => {
  test("compiles a manifest with references against its own directory", async () => {
    const dir = await createProject({
      ".rulecast-rules.yaml": stringify([
        touchRule("ok"),
        touchRule("ok"),
        detectRule("bad", { detect: { nope: {} } }),
      ]),
      "docs/api.md": conventions,
    })
    const { rules, diagnostics } = await compileManifest(dir, registry)
    expect(rules).toEqual([])
    expect(diagnostics.map((d) => [d.source, d.rule, d.message])).toEqual([
      [".rulecast-rules.yaml", "bad", 'unknown detector "nope"'],
      [".rulecast-rules.yaml", "ok", 'rule "ok" is defined more than once'],
      [".rulecast-rules.yaml", "ok", 'rule "ok" is defined more than once'],
    ])
  })

  test("a missing or malformed manifest is one diagnostic", async () => {
    expect((await compileManifest(await createProject({}), registry)).diagnostics).toEqual([
      { source: ".rulecast-rules.yaml", rule: null, message: ".rulecast-rules.yaml not found", level: "error" },
    ])
    const notList = await createProject({ ".rulecast-rules.yaml": "id: x\n" })
    expect((await compileManifest(notList, registry)).diagnostics[0]!.message).toBe(
      ".rulecast-rules.yaml: must be a list of rules",
    )
  })

  test("a valid manifest compiles every rule", async () => {
    const dir = await createProject({
      ".rulecast-rules.yaml": stringify([touchRule("a"), detectRule("b")]),
      "docs/api.md": conventions,
    })
    const { rules, diagnostics } = await compileManifest(dir, registry)
    expect(diagnostics).toEqual([])
    expect(rules.map((rule) => [rule.id, rule.source, rule.context.map((spec) => spec.path)])).toEqual([
      ["a", "local", ["docs/api.md"]],
      ["b", "local", []],
    ])
  })
})

describe("compile: unattended mode", () => {
  const config = {
    unattended: { escalate: ["loud", "nope"] },
    ...local(
      detectRule("loud", { severity: "warning" }),
      detectRule("quiet", { severity: "warning" }),
      detectRule("guarded", { detect: { guarding: {} }, refuse_write: "unattended" }),
      detectRule("always", { detect: { guarding: {} }, refuse_write: true }),
    ),
  }
  const compiled = async (env?: Record<string, string>) => {
    const root = await createProject({ "docs/api.md": conventions, ".rulecast-config.yaml": stringify(config) })
    return compile({ root, registry, repos: cachedRepos(TEST_HOME), ...(env === undefined ? {} : { env }) })
  }
  const shape = (project: Awaited<ReturnType<typeof compiled>>) =>
    project.rules.map((r) => [r.id, r.severity, r.refuseWrite])

  test("escalates the named warning rules and arms refuse_write: unattended", async () => {
    const project = await compiled({ RULECAST_MODE: "unattended" })
    expect(project.mode).toEqual({ mode: "unattended", source: "env", detail: "RULECAST_MODE=unattended" })
    expect(shape(project)).toEqual([
      ["loud", "error", false],
      ["quiet", "warning", false],
      ["guarded", "error", true],
      ["always", "error", true],
    ])
  })

  test("attended, the rules are as written; without an environment, attended whatever is set", async () => {
    const attended = [
      ["loud", "warning", false],
      ["quiet", "warning", false],
      ["guarded", "error", false],
      ["always", "error", true],
    ]
    expect(shape(await compiled({}))).toEqual(attended)
    expect(shape(await compiled())).toEqual(attended)
    expect((await compiled()).mode.source).toBe("default")
  })

  test("a rule's own escalate: true is the same as being named; an override's escalate: false turns it off", async () => {
    const url = await createRuleRepo([
      {
        tag: "v1.0.0",
        files: {
          ".rulecast-rules.yaml": stringify([
            detectRule("pack/a", { severity: "warning", escalate: true }),
            detectRule("pack/b", { severity: "warning", escalate: true }),
          ]),
        },
      },
    ])
    const root = await createProject({
      ".rulecast-config.yaml": stringify({
        repos: [{ repo: url, rev: "v1.0.0", rules: [{ id: "pack/a" }, { id: "pack/b", escalate: false }] }],
      }),
    })
    const project = (env: Record<string, string>) => compile({ root, registry, repos: fetchingRepos(TEST_HOME), env })
    const unattended = await project({ RULECAST_MODE: "unattended" })
    expect(unattended.diagnostics).toEqual([])
    expect(shape(unattended)).toEqual([
      ["pack/a", "error", false],
      ["pack/b", "warning", false],
    ])
    expect(shape(await project({}))).toEqual([
      ["pack/a", "warning", false],
      ["pack/b", "warning", false],
    ])
  })

  test("an escalation naming no rule is a warning in every mode", async () => {
    for (const env of [{}, { CI: "true" }] as Record<string, string>[]) {
      expect((await compiled(env)).diagnostics.map((d) => [d.rule, d.message, d.level])).toEqual([
        ["nope", "unattended.escalate names no configured rule", "warning"],
      ])
    }
  })
})
