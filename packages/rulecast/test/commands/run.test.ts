import { rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { NOTHING_STAGED } from "../../src/adapters/cli/format"
import { appendWork, sessionDir } from "../../src/core/session/session"
import { runCli } from "../helpers/cli"
import { localConfig } from "../helpers/config"
import { backendConventions, createFixture, fixtureFiles, fixtureRules } from "../helpers/fixture"
import { createRepo, git } from "../helpers/git"
import { stateDirFor, testEnv } from "../helpers/home"
import { stubAgentCli, stubStdin } from "../helpers/llm"
import { pipelineAt } from "../helpers/pipeline"
import { createProject } from "../helpers/project"

const USERS = "app/services/users.py"
const VIOLATION = "def get():\n    raise HTTPException(404)\n    raise HTTPException(500)\n"

const run = (cwd: string, ...argv: string[]) => runCli(cwd, ["run", ...argv])
const lines = (stdout: string) => JSON.parse(stdout).findings.map((finding: { line: number }) => finding.line)

describe("rulecast run: file selection", () => {
  test("--all-files checks every file git knows about", async () => {
    const root = await createFixture()
    const result = await run(root, "--all-files")
    expect(result.code).toBe(1)
    expect(result.stdout).toContain("app/services/users.py:2:5  error    backend/no-httpexception")
    expect(result.stdout).toContain("src/client/api.ts:1:1  warning  frontend/no-generated-edits")
    expect(result.stdout).toContain("checked all 4 files\nfindings: 1 error, 1 warning")
    // The backlog is what is left on screen: the count is the thing to act on. Its note about stock
    // and rate is for --summary, where someone asked about adoption.
    expect(result.stdout.trimEnd().split("\n").at(-1)).toMatch(
      /^\s+(app\/services\/users\.py|src\/client\/api\.ts)\s+1$/,
    )
    expect(result.stdout).toContain("backlog: 2 violations in 2 files")
    expect(result.stdout).not.toContain("This is the stock, not a rate.")
    expect((await run(root, "--all-files", "--summary")).stdout).toContain("This is the stock, not a rate.")
  })

  test("--summary prints the backlog alone, with the same exit code", async () => {
    const root = await createFixture()
    const summary = await run(root, "--all-files", "--summary")
    expect(summary.code).toBe(1)
    expect(summary.stdout).toContain("backlog: 2 violations in 2 files")
    expect(summary.stdout).not.toContain("app/services/users.py:2:5")
    expect(summary.code).toBe((await run(root, "--all-files")).code)
  })

  test("--summary works with any file selection and reports nothing when there is nothing", async () => {
    const root = await createFixture()
    expect(await run(root, "--summary")).toMatchObject({ code: 0, stdout: `${NOTHING_STAGED}\n` })
    expect(await run(root, "--all-files", "--summary")).toMatchObject({ code: 1 })
  })

  test("--summary with --format sarif is a usage error naming both", async () => {
    const root = await createFixture()
    const result = await run(root, "--all-files", "--summary", "--format", "sarif")
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("--summary cannot be combined with --format sarif")
  })

  test("--format json carries the backlog whatever flags were given", async () => {
    const root = await createFixture()
    const result = await run(root, "--all-files", "--format", "json")
    const parsed = JSON.parse(result.stdout)
    expect(parsed.backlog.totalViolations).toBe(2)
    expect(parsed.backlog.rules.map((entry: { rule: string }) => entry.rule).sort()).toEqual([
      "backend/no-httpexception",
      "frontend/no-generated-edits",
    ])
  })

  test("without flags only staged files are checked", async () => {
    const root = await createFixture()
    expect(await run(root)).toMatchObject({ code: 0, stdout: `${NOTHING_STAGED}\n` })
    await writeFile(path.join(root, USERS), VIOLATION)
    expect((await run(root)).stdout).toBe(`${NOTHING_STAGED}\n`)
    await git(root, "add", USERS)
    const result = await run(root, "--format", "json")
    expect(result.code).toBe(1)
    // Judged against HEAD, as the agent hook judges against its baseline: line 2 was committed.
    expect(lines(result.stdout)).toEqual([3])
    expect(JSON.parse(result.stdout).preexistingSummary).toEqual([
      { rule: "backend/no-httpexception", file: USERS, count: 1 },
    ])
  })

  test("--files resolves paths relative to the current directory", async () => {
    const root = await createFixture()
    const result = await run(path.join(root, "src"), "--files", "client/api.ts", "--format", "json")
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout).findings.map((finding: { rule: string }) => finding.rule)).toEqual([
      "frontend/no-generated-edits",
    ])
  })

  test("--from-ref checks files changed since the merge base, classified against it", async () => {
    const root = await createFixture()
    await git(root, "checkout", "-q", "-b", "feature")
    expect((await run(root, "--from-ref", "main")).stdout).toBe("checked 0 changed files\nno findings\n")

    await writeFile(path.join(root, USERS), VIOLATION)
    const uncommitted = await run(root, "--from-ref", "main", "--format", "json")
    expect(uncommitted.code).toBe(1)
    expect(lines(uncommitted.stdout)).toEqual([3])
    expect(JSON.parse(uncommitted.stdout).preexistingSummary).toEqual([
      { rule: "backend/no-httpexception", file: USERS, count: 1 },
    ])

    await git(root, "commit", "-qam", "change")
    expect(lines((await run(root, "--from-ref", "main", "--to-ref", "feature", "--format", "json")).stdout)).toEqual([
      3,
    ])
    expect((await run(root, "--from-ref", "main", "--to-ref", "main")).stdout).toBe(
      "checked 0 changed files\nno findings\n",
    )
  })

  test("--session verifies the session's edited files without deciding a stop", async () => {
    const root = await createFixture()
    expect((await run(root, "--session", "s1")).stdout).toBe("checked the session's edited files\nno findings\n")
    await writeFile(path.join(root, USERS), VIOLATION)
    await pipelineAt(root, { kind: "edit", files: [USERS], cwd: root, session: { id: "s1" } })

    const result = await run(root, "--session", "s1", "--format", "json")
    expect(result.code).toBe(1)
    expect(lines(result.stdout)).toEqual([3])
    expect(JSON.parse(result.stdout).stop).toBeNull()
    // The CLI run did not use up the agent's stop block.
    const stop = await pipelineAt(
      root,
      { kind: "verify", files: [], cwd: root, session: { id: "s1" } },
      { stopGate: true },
    )
    expect(stop.delivery.stop).toBe("block")
  })
})

describe("rulecast run --session: rules the session disabled", () => {
  test("a rule a detector failure disabled earlier makes the run incomplete, and says so", async () => {
    const root = await createFixture()
    await writeFile(path.join(root, USERS), VIOLATION)
    await pipelineAt(root, { kind: "edit", files: [USERS], cwd: root, session: { id: "s1" } })
    await appendWork(sessionDir(stateDirFor(root), "s1"), [
      { t: "disabled", rule: "backend/no-httpexception", reason: "regex crashed" },
    ])

    const result = await run(root, "--session", "s1", "--format", "json")
    expect(result.code).toBe(3)
    const json = JSON.parse(result.stdout)
    expect(json.complete).toBe(false)
    expect(json.findings).toEqual([])
    // Named once, under `disabled`, and not again among the warnings (#29 and #25 on integration).
    expect(json.disabled).toEqual([{ reason: "regex detector: regex crashed", rules: ["backend/no-httpexception"] }])
    expect(json.warnings.join("\n")).not.toContain("backend/no-httpexception")

    const terminal = await run(root, "--session", "s1")
    expect(terminal.code).toBe(3)
    expect(terminal.stdout.match(/regex crashed/g)).toHaveLength(1)
    expect(terminal.stdout).toContain("incomplete: 1 rule did not run")
    expect(terminal.stdout).not.toContain("rulecast problems:")
  })

  test("a disabled rule that would not have run here is not listed, and the run is complete", async () => {
    const root = await createFixture()
    await writeFile(path.join(root, USERS), VIOLATION)
    await pipelineAt(root, { kind: "edit", files: [USERS], cwd: root, session: { id: "s1" } })
    await appendWork(sessionDir(stateDirFor(root), "s1"), [
      { t: "disabled", rule: "frontend/no-generated-edits", reason: "path crashed" },
    ])

    const result = await run(root, "--session", "s1", "backend/no-httpexception", "--format", "json")
    const json = JSON.parse(result.stdout)
    expect(json).toMatchObject({ complete: true, disabled: [] })
    expect(result.code).toBe(1)
  })
})

describe("rulecast run RULE_ID: another rule's problem", () => {
  test("a rule that failed to compile is not that run's, in `disabled` or the exit code", async () => {
    const bad = { ...fixtureRules[0]!, id: "backend/bad", detect: { regex: { pattern: "(" } } }
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([fixtureRules[0]!, bad]),
      [USERS]: fixtureFiles[USERS]!,
      "conventions/backend.md": backendConventions,
    })
    const result = await run(root, "--all-files", "backend/no-httpexception", "--format", "json")
    expect(JSON.parse(result.stdout)).toMatchObject({ complete: true, disabled: [] })
    expect(result.code).toBe(1)
  })
})

/**
 * The DX review's reproductions (plan 10, H1 and H2): a git hook must judge a commit as it will be
 * committed, against HEAD, and a push as it will be pushed.
 */
describe("rulecast run: staged and pushed content", () => {
  const OLD = "def get():\n    raise HTTPException(404)\n"

  test("a commit that touches a file with an old violation passes; the old line is backlog", async () => {
    const root = await createFixture()
    await writeFile(path.join(root, USERS), `"""User service."""\n${OLD}`)
    await git(root, "add", USERS)
    const result = await run(root, "--format", "json")
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout).findings).toEqual([])
    expect(JSON.parse(result.stdout).preexistingSummary).toEqual([
      { rule: "backend/no-httpexception", file: USERS, count: 1 },
    ])
  })

  test("a violation staged and then fixed only in the working tree still fails the commit", async () => {
    const root = await createFixture()
    await writeFile(path.join(root, USERS), `${OLD}    raise HTTPException(500)\n`)
    await git(root, "add", USERS)
    await writeFile(path.join(root, USERS), OLD)
    const result = await run(root, "--format", "json")
    expect(result.code).toBe(1)
    expect(lines(result.stdout)).toEqual([3])
  })

  test("a finding's id hashes the staged line, not the one in the working tree", async () => {
    const root = await createFixture()
    const staged = `${OLD}    raise HTTPException(500)\n`
    await writeFile(path.join(root, USERS), staged)
    await git(root, "add", USERS)
    await writeFile(path.join(root, USERS), `${OLD}    raise HTTPException(500)  # and something else\n`)
    const ids = async () =>
      JSON.parse((await run(root, "--format", "json")).stdout).findings.map((finding: { id: string }) => finding.id)
    const withUnstaged = await ids()
    await writeFile(path.join(root, USERS), staged)
    expect(withUnstaged).toEqual(await ids())
  })

  test("a clean staged file passes whatever the working tree holds", async () => {
    const root = await createFixture()
    await writeFile(path.join(root, USERS), `${OLD}# a comment\n`)
    await git(root, "add", USERS)
    await writeFile(path.join(root, USERS), `${OLD}    raise HTTPException(500)\n`)
    expect((await run(root)).code).toBe(0)
  })

  test("--to-ref judges the commit, not uncommitted edits", async () => {
    const root = await createFixture()
    await git(root, "checkout", "-q", "-b", "feature")
    await writeFile(path.join(root, USERS), `${OLD}# a comment\n`)
    await git(root, "commit", "-qam", "clean change")
    await writeFile(path.join(root, USERS), `${OLD}    raise HTTPException(500)\n`)
    const result = await run(root, "--from-ref", "main", "--to-ref", "HEAD", "--format", "json")
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout).findings).toEqual([])
  })

  test("before the first commit there is no baseline: every finding is new", async () => {
    const root = await createProject(fixtureFiles)
    await git(root, "init", "-q", "-b", "main")
    await git(root, "add", "-A")
    const result = await run(root, "--format", "json")
    expect(result.code).toBe(1)
    const users = JSON.parse(result.stdout).findings.filter((finding: { file: string }) => finding.file === USERS)
    expect(users.map((finding: { line: number; status: string }) => [finding.line, finding.status])).toEqual([
      [2, "new"],
    ])
  })

  test("a command rule is handed the staged content", async () => {
    const script = [
      'import { readFileSync } from "node:fs"',
      "const out = []",
      "for (const file of process.argv.slice(2)) {",
      '  readFileSync(file, "utf8").split("\\n").forEach((text, i) => {',
      '    if (text.includes("BAD")) out.push({ file, line: i + 1, text })',
      "  })",
      "}",
      "console.log(JSON.stringify(out))",
    ].join("\n")
    const rules = [
      {
        id: "scripts/no-bad",
        name: "No BAD",
        files: "^app/.*\\.py$",
        detect: { command: { run: ["node", "check.mjs", "{{files}}"], output: "json" } },
        message: "{{file}}:{{line}} says BAD.",
      },
    ]
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig(rules),
      "check.mjs": script,
      "app/a.py": "ok\n",
    })
    await writeFile(path.join(root, "app/a.py"), "ok\nBAD\n")
    await git(root, "add", "app/a.py")
    await writeFile(path.join(root, "app/a.py"), "ok\n")
    const result = await run(root, "--format", "json")
    expect(result.code).toBe(1)
    const findings = JSON.parse(result.stdout).findings
    expect(findings.map((finding: { file: string; line: number }) => [finding.file, finding.line])).toEqual([
      ["app/a.py", 2],
    ])
  })
})

describe("rulecast run: rules and errors", () => {
  test("RULE_ID runs only that rule", async () => {
    const root = await createFixture()
    const result = await run(root, "backend/no-httpexception", "--all-files", "--format", "json")
    expect(result.code).toBe(1)
    expect(JSON.parse(result.stdout).findings.map((finding: { rule: string }) => finding.rule)).toEqual([
      "backend/no-httpexception",
    ])
    const unknown = await run(root, "nope", "--all-files")
    expect(unknown.code).toBe(2)
    expect(unknown.stderr).toContain('no rule "nope" (see rulecast validate)')
  })

  test.each([
    [["--format", "xml"], 'unknown format "xml"'],
    [["--to-ref", "main"], "--to-ref needs --from-ref"],
    [["--all-files", "--files", "a.py"], "--all-files and --files cannot be combined"],
    [["--from-ref", "main", "--all-files"], "--from-ref cannot be combined with --all-files or --files"],
    [["--files"], "--files needs at least one file"],
    [["--ref", "v1"], "--ref only applies to try-repo"],
    [["a", "b"], "unexpected arguments: b"],
    [["--from-ref", "nope"], "nope"],
  ])("usage problems exit 2: %j", async (argv, message) => {
    const root = await createFixture()
    const result = await run(root, ...argv)
    expect(result.code).toBe(2)
    expect(result.stderr).toContain(message)
  })

  test("outside a project run fails", async () => {
    const root = await createProject({})
    const result = await run(root, "--all-files")
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("no .rulecast-config.yaml in")
  })
})

describe("rulecast run: the output contract", () => {
  const regexRule = fixtureRules[0]!
  /** A command rule whose tool always fails with exit 2, which the rule declares an error. */
  const brokenTool = {
    id: "scripts/broken",
    name: "Broken tool",
    files: "^app/.*\\.py$",
    detect: { command: { run: ["node", "-e", "process.exit(2)"], output: "json", exit_codes: { error: [2] } } },
    message: "{{file}}:{{line}} never fires.",
  }
  const json = (stdout: string) => JSON.parse(stdout)

  test("a finding keeps its id after unrelated lines are inserted above it", async () => {
    const root = await createFixture()
    const before = json((await run(root, "--all-files", "--format", "json")).stdout)
    expect(before.schemaVersion).toBe(1)
    const [finding] = before.findings.filter((entry: { rule: string }) => entry.rule === regexRule.id)
    expect(finding).toMatchObject({ id: expect.stringMatching(/^[0-9a-f]{16}$/), line: 2, endLine: 2 })

    await writeFile(path.join(root, USERS), `import os\n\n\n${fixtureFiles[USERS]}`)
    const after = json((await run(root, "--all-files", "--format", "json")).stdout)
    const [moved] = after.findings.filter((entry: { rule: string }) => entry.rule === regexRule.id)
    expect(moved.line).toBe(5)
    expect(moved.id).toBe(finding.id)
  })

  test("a detector that fails is exit 3, and the findings of the rules that ran are still reported", async () => {
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([regexRule, brokenTool]),
      [USERS]: fixtureFiles[USERS]!,
      "conventions/backend.md": backendConventions,
    })
    const result = await run(root, "--all-files", "--format", "json")
    expect(result.code).toBe(3)
    const parsed = json(result.stdout)
    expect(parsed.complete).toBe(false)
    expect(parsed.findings.map((finding: { rule: string }) => finding.rule)).toEqual([regexRule.id])
    // Named once, under `disabled` (#29), not again among the warnings.
    expect(parsed.disabled.flatMap((group: { rules: string[] }) => group.rules)).toEqual(["scripts/broken"])
  })

  test("a verify timeout is exit 3", async () => {
    const slow = {
      ...brokenTool,
      id: "scripts/slow",
      detect: { command: { run: ["node", "-e", "setTimeout(() => {}, 5000)"], output: "json" } },
    }
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([regexRule, slow], { timeouts: { verify_ms: 300 } }),
      [USERS]: fixtureFiles[USERS]!,
      "conventions/backend.md": backendConventions,
    })
    const result = await run(root, "--all-files", "--format", "json")
    expect(result.code).toBe(3)
    expect(json(result.stdout)).toMatchObject({ complete: false, findings: [{ rule: regexRule.id }] })
  })

  test("one rule that fails to compile is exit 3 beside a rule that fires, not a hidden 2", async () => {
    const bad = { ...regexRule, id: "backend/bad", detect: { regex: { pattern: "(" } } }
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([regexRule, bad]),
      [USERS]: fixtureFiles[USERS]!,
      "conventions/backend.md": backendConventions,
    })
    const result = await run(root, "--all-files")
    expect(result.code).toBe(3)
    expect(result.stdout).toContain(`${USERS}:2:5  error    ${regexRule.id}`)
    expect(result.stdout).toContain("did not run:\n  - 1 rule disabled: .rulecast-config.yaml: ")
    const parsed = json((await run(root, "--all-files", "--format", "json")).stdout)
    expect(parsed.disabled.flatMap((group: { rules: string[] }) => group.rules)).toEqual(["backend/bad"])
  })

  test.each([
    ["an unparseable config", "repos: ["],
    ["a config newer than rulecast", localConfig([regexRule], { minimum_rulecast_version: "99.0.0" })],
  ])("%s is exit 2, with nothing on stdout", async (_, config) => {
    const root = await createRepo({
      ".rulecast-config.yaml": config,
      [USERS]: fixtureFiles[USERS]!,
      "conventions/backend.md": backendConventions,
    })
    for (const format of ["terminal", "json", "sarif"]) {
      const result = await run(root, "--all-files", "--format", format)
      expect(result).toMatchObject({ code: 2, stdout: "" })
      expect(result.stderr).toContain(".rulecast-config.yaml")
      expect(result.stderr).toContain("rulecast validate")
    }
  })

  test("sarif reports a pre-existing finding as unchanged, with the id json gives it", async () => {
    const root = await createFixture()
    await git(root, "checkout", "-q", "-b", "feature")
    await writeFile(path.join(root, USERS), VIOLATION)
    const result = await run(root, "--from-ref", "main", "--format", "sarif")
    expect(result.code).toBe(1)
    const sarifRun = JSON.parse(result.stdout).runs[0]
    const states = sarifRun.results.map(
      (entry: { baselineState: string; locations: { physicalLocation: { region: { startLine: number } } }[] }) => [
        entry.locations[0]!.physicalLocation.region.startLine,
        entry.baselineState,
      ],
    )
    expect(states).toEqual([
      [3, "new"],
      [2, "unchanged"],
    ])
    expect(sarifRun.tool.driver.rules[0]).toMatchObject({
      id: regexRule.id,
      help: { markdown: expect.stringContaining("Services raise domain exceptions.") },
    })
    expect(sarifRun.invocations[0].executionSuccessful).toBe(true)

    const parsed = json((await run(root, "--from-ref", "main", "--format", "json")).stdout)
    expect(parsed.preexisting).toMatchObject([{ status: "preexisting", line: 2 }])
    expect(sarifRun.results[1].partialFingerprints["rulecastFindingId/v1"]).toBe(parsed.preexisting[0].id)
  })

  test("sarif help includes the mapped sections", async () => {
    const root = await createRepo({
      "src/a.js": 'console.log("hi")\n',
      "lint.sh": `echo '[{"file":"src/a.js","line":1,"ruleId":"no-console","message":"Unexpected console statement."}]'\n`,
      "docs/js.md": "# JS\n\n## Logging\nUse the logger, not console.\n",
      ".rulecast-config.yaml": localConfig([
        {
          id: "lint",
          name: "Lint errors",
          files: "\\.js$",
          detect: { command: { run: ["sh", "lint.sh", "{{files}}"] } },
          message: "{{message}} ({{ruleId}})",
          context_by_rule: { "no-console": "@docs/js.md#logging" },
        },
      ]),
    })
    const sarif = JSON.parse((await run(root, "--all-files", "--format", "sarif")).stdout).runs[0]
    expect(sarif.tool.driver.rules[0]).toMatchObject({
      id: "lint",
      help: { markdown: expect.stringContaining("Use the logger, not console.") },
      properties: { context: ["docs/js.md#logging"] },
    })
    // The json form says what the finding points to.
    const parsed = json((await run(root, "--all-files", "--format", "json")).stdout)
    expect(parsed.findings.map((finding: { docs?: unknown }) => finding.docs)).toEqual([{ ref: "docs/js.md#logging" }])
  })
})

describe("rulecast run: turning findings and rules off", () => {
  test("a rulecast-ignore drops the finding, and the backlog counts it", async () => {
    const root = await createFixture()
    await writeFile(
      path.join(root, USERS),
      "def get():\n    # rulecast-ignore: backend/no-httpexception legacy endpoint\n    raise HTTPException(404)\n",
    )
    const result = await run(root, "--all-files")
    expect(result.stdout).not.toContain("app/services/users.py:3")
    expect(result.stdout).toContain("ignored: 1 finding by rulecast-ignore comments")
    const json = JSON.parse((await run(root, "--all-files", "--format", "json")).stdout)
    expect(json.ignored).toEqual([
      {
        id: expect.stringMatching(/^[0-9a-f]{16}$/),
        rule: "backend/no-httpexception",
        file: USERS,
        line: 3,
        reason: "legacy endpoint",
      },
    ])
  })

  test("an ignore without a reason keeps the finding and says so", async () => {
    const root = await createFixture()
    await writeFile(
      path.join(root, USERS),
      "def get():\n    raise HTTPException(404)  # rulecast-ignore: backend/no-httpexception\n",
    )
    const result = await run(root, "--all-files")
    expect(result.code).toBe(1)
    expect(result.stdout).toContain(`${USERS}:2: rulecast-ignore needs a reason after the rule id`)
  })

  test("an ignore counts only in the content being judged: an unstaged one does not excuse a commit", async () => {
    const root = await createFixture()
    await writeFile(path.join(root, USERS), `${VIOLATION}`)
    await git(root, "add", USERS)
    await writeFile(
      path.join(root, USERS),
      "def get():\n    raise HTTPException(404)\n    raise HTTPException(500)  # rulecast-ignore: backend/no-httpexception x\n",
    )
    expect((await run(root)).code).toBe(1)
  })

  test("an ignore added in a staged change silences its finding in unattended mode too: run always runs attended", async () => {
    const root = await createFixture()
    await writeFile(
      path.join(root, USERS),
      "def get():\n    raise HTTPException(404)\n    raise HTTPException(500)  # rulecast-ignore: backend/no-httpexception x\n",
    )
    await git(root, "add", USERS)
    const result = await runCli(root, ["run"], "", { ...testEnv, RULECAST_MODE: "unattended" })
    expect(result.code).toBe(0)
    expect(result.stdout).not.toContain(`${USERS}:3`)
  })

  test("enabled: false switches a rule off without deleting it", async () => {
    const rules = fixtureRules.map((entry) =>
      entry.id === "backend/no-httpexception" ? { ...entry, enabled: false } : entry,
    )
    const root = await createRepo({ ...fixtureFiles, ".rulecast-config.yaml": localConfig(rules) })
    const json = JSON.parse((await run(root, "--all-files", "--format", "json")).stdout)
    expect(json.findings.map((finding: { rule: string }) => finding.rule)).toEqual(["frontend/no-generated-edits"])
  })
})

describe("rulecast run: metered rules in a staged run", () => {
  beforeEach(() => vi.stubEnv("PATH", "/usr/bin:/bin"))
  afterEach(() => vi.unstubAllEnvs())

  const LLM_RULES = [
    {
      id: "py/thin",
      name: "Thin routes",
      files: "^app/",
      detect: { llm: { model: "haiku", question: "Does this do too much?" } },
      message: "{{file}}:{{line}} does too much. {{reason}}",
    },
  ]

  async function staged() {
    const root = await createRepo({ ".rulecast-config.yaml": localConfig(LLM_RULES), "app/a.py": "x = 1\n" })
    await stubAgentCli(root, "claude")
    await writeFile(path.join(root, "app/a.py"), "x = 2\n")
    await git(root, "add", "app/a.py")
    return root
  }

  test("a staged run skips them and says which, and how to include them", async () => {
    const root = await staged()
    const result = await run(root)
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("skipped 1 metered rule (py/thin): costs money per file. Pass --llm to include it.")
    expect(await stubStdin(root, "claude")).toEqual([])
    expect(JSON.parse((await run(root, "--format", "json")).stdout).skipped).toEqual(["py/thin"])
  })

  test("a disabled metered rule is not reported as skipped", async () => {
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([{ ...LLM_RULES[0], enabled: false }]),
      "app/a.py": "x = 1\n",
    })
    await writeFile(path.join(root, "app/a.py"), "x = 2\n")
    await git(root, "add", "app/a.py")
    expect((await run(root)).stdout).not.toContain("skipped")
  })

  test("--summary says what it skipped and what it checked", async () => {
    const root = await staged()
    const result = await run(root, "--summary")
    expect(result.stdout).toContain("skipped 1 metered rule (py/thin)")
    expect(result.stdout).toContain("checked 1 staged file")
  })

  test("--llm includes them", async () => {
    const root = await staged()
    const result = await run(root, "--llm")
    expect(result.stdout).not.toContain("skipped")
    expect(await stubStdin(root, "claude")).toHaveLength(1)
  })

  test("other selections run them, and --no-llm skips them anywhere", async () => {
    const root = await staged()
    await run(root, "--all-files")
    expect(await stubStdin(root, "claude")).toHaveLength(1)
    const skipped = await run(root, "--all-files", "--no-llm")
    expect(skipped.stdout).toContain("skipped 1 metered rule (py/thin)")
    expect(await stubStdin(root, "claude")).toHaveLength(1)
  })

  test("--llm with --no-llm is a usage error", async () => {
    const root = await staged()
    const result = await run(root, "--llm", "--no-llm")
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("--llm and --no-llm cannot be combined")
  })
})

/** #29: a run where configured rules could not run must never read as clean. */
describe("rulecast run: rules that did not run", () => {
  const MISSING_TOOL = {
    id: "shell",
    name: "Shell",
    files: "\\.py$",
    detect: { command: { run: ["definitely-not-a-real-binary-9x7", "{{files}}"] } },
    message: "{{file}}:{{line}} bad.",
  }

  test("a detector whose tool is missing says incomplete, names the rule in json, and exits 3", async () => {
    const root = await createRepo({ ".rulecast-config.yaml": localConfig([MISSING_TOOL]), "a.py": "x = 1\n" })
    const terminal = await run(root, "--all-files")
    expect(terminal.code).toBe(3)
    expect(terminal.stdout).toMatch(/did not run:\n {2}- 1 rule disabled: command detector: /)
    expect(terminal.stdout).toContain("no findings · incomplete: 1 rule did not run (see above)\n")
    // Said once, under "did not run", not again among rulecast's problems.
    expect(terminal.stdout).not.toContain("rulecast problems:")
    const json = JSON.parse((await run(root, "--all-files", "--format", "json")).stdout)
    expect(json.disabled).toEqual([{ reason: expect.stringMatching(/^command detector: /), rules: ["shell"] }])
  })

  test("a rule repo that cannot be fetched counts the rules it held", async () => {
    const missing = path.join(await createProject({}), "no-such-repo.git")
    const root = await createRepo({
      ".rulecast-config.yaml": `repos:\n  - repo: ${missing}\n    rev: v1.0.0\n    rules:\n      - id: a\n      - id: b\n`,
      "a.py": "x = 1\n",
    })
    const result = await run(root, "--all-files", "--format", "json")
    expect(result.code).toBe(3)
    expect(JSON.parse(result.stdout).disabled).toEqual([
      { reason: expect.stringContaining(`${missing}@v1.0.0: fetch failed`), rules: ["a", "b"] },
    ])
  })

  test("--session names a rule the agent's session disabled, which it skips", async () => {
    const root = await createRepo({ ".rulecast-config.yaml": localConfig([MISSING_TOOL]), "a.py": "x = 1\n" })
    // Changed in the session, so the rule would have run on it here.
    await writeFile(path.join(root, "a.py"), "x = 2\n")
    await pipelineAt(root, { kind: "edit", files: ["a.py"], cwd: root, session: { id: "s1" } })
    const result = await run(root, "--session", "s1", "--format", "json")
    expect(result.code).toBe(3)
    expect(JSON.parse(result.stdout)).toMatchObject({
      complete: false,
      disabled: [{ reason: expect.stringMatching(/^command detector: /), rules: ["shell"] }],
    })
  })

  test("a clean run has nothing disabled", async () => {
    const root = await createFixture()
    expect(JSON.parse((await run(root, "--all-files", "--format", "json")).stdout).disabled).toEqual([])
  })
})

describe("rulecast run: a scope: removed rule", () => {
  const TEST = "tests/test_pricing.py"
  const ASSERTS = "def test_total():\n    assert total([1, 2]) == 3\n    assert total([]) == 0\n"
  const rule = {
    id: "tests/keep-assertions",
    name: "Assertions are not removed",
    files: "^tests/",
    scope: "removed",
    detect: { "ast-grep": { language: "python", rule: { kind: "assert_statement" } } },
    message: "{{file}}:{{line}} removes assertions ({{removed}} of {{baseline}} removed).",
  }

  test("--from-ref reports an assertion the branch removed; --all-files has no baseline and reports nothing", async () => {
    const root = await createRepo({ ".rulecast-config.yaml": localConfig([rule]), [TEST]: ASSERTS })
    await git(root, "checkout", "-q", "-b", "feature")
    await writeFile(path.join(root, TEST), "def test_total():\n    assert total([1, 2]) == 3\n")
    await git(root, "commit", "-qam", "drop an assert")

    const ranged = await run(root, "--from-ref", "main", "--format", "json")
    expect(ranged.code).toBe(1)
    expect(JSON.parse(ranged.stdout).findings).toEqual([
      expect.objectContaining({
        rule: "tests/keep-assertions",
        status: "new",
        // The deletion is at the end of the file: its last line, not the one after it.
        line: 2,
        message: "tests/test_pricing.py:2 removes assertions (1 of 2 removed).",
      }),
    ])

    const all = await run(root, "--all-files")
    expect(all.code).toBe(0)
    expect(all.stdout).toContain("no findings")
  })

  test("a staged run counts against HEAD", async () => {
    const root = await createRepo({ ".rulecast-config.yaml": localConfig([rule]), [TEST]: ASSERTS })
    await writeFile(path.join(root, TEST), "def test_total():\n    total([1, 2])\n")
    await git(root, "add", TEST)
    const staged = await run(root, "--format", "json")
    expect(JSON.parse(staged.stdout).findings.map((finding: { message: string }) => finding.message)).toEqual([
      "tests/test_pricing.py:2 removes assertions (2 of 2 removed).",
    ])
  })
})

describe("rulecast run: an llm rule told what the change removed elsewhere (#72)", () => {
  beforeEach(() => vi.stubEnv("PATH", "/usr/bin:/bin"))
  afterEach(() => vi.unstubAllEnvs())

  const rule = (removed: boolean) => ({
    id: "py/one-model",
    name: "One model per concept",
    files: "^app/",
    detect: {
      llm: {
        model: "sonnet",
        question: "Does this add a second model of a concept?",
        ...(removed ? { removed_definitions: true } : {}),
      },
    },
    message: "{{file}}:{{line}} {{reason}}",
  })

  /** A class moved from app/a.py into a new app/b.py, in one commit. */
  async function moved(removed: boolean) {
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([rule(removed)]),
      "app/a.py": "class Order:\n    pass\n\nx = 1\n",
    })
    await stubAgentCli(root, "claude")
    await writeFile(path.join(root, "app/a.py"), "x = 1\n")
    await writeFile(path.join(root, "app/b.py"), "class Order:\n    pass\n")
    await git(root, "add", "-A")
    await git(root, "commit", "-q", "-m", "move Order")
    await run(root, "--from-ref", "HEAD~1", "--to-ref", "HEAD", "--llm")
    return stubStdin(root, "claude")
  }

  test("with removed_definitions, the prompt for the new file lists the class cut from the other", async () => {
    const prompts = await moved(true)
    const forB = prompts.find((prompt) => prompt.includes("## File: app/b.py"))
    expect(forB).toContain("## Removed elsewhere in this change")
    expect(forB).toContain("- app/a.py: class Order:")
    // A file is not told about its own removals.
    expect(prompts.find((prompt) => prompt.includes("## File: app/a.py"))).not.toContain("Removed elsewhere")
  })

  test("without it, the prompt is as before", async () => {
    for (const prompt of await moved(false)) expect(prompt).not.toContain("Removed elsewhere")
  })

  // The usual move: the old file goes. A deleted file is in no list of changed files, so it is
  // found on its own; each way of choosing files is checked, since each reads the change differently.
  test.each([
    ["--from-ref with --to-ref", ["--from-ref", "HEAD~1", "--to-ref", "HEAD"], true],
    ["--from-ref on the working tree", ["--from-ref", "HEAD"], false],
    ["a staged run", [], false],
  ])("a definition in a deleted file is listed: %s", async (_name, args, commit) => {
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([rule(true)]),
      "app/a.py": "class Order:\n    pass\n\nclass Other:\n    pass\n",
    })
    await stubAgentCli(root, "claude")
    await rm(path.join(root, "app/a.py"))
    await writeFile(path.join(root, "app/b.py"), "class Order:\n    pass\n")
    if (args.length === 0 || commit) await git(root, "add", "-A")
    if (commit) await git(root, "commit", "-q", "-m", "move Order")
    await run(root, ...args, "--llm")
    const forB = (await stubStdin(root, "claude")).find((prompt) => prompt.includes("## File: app/b.py"))
    expect(forB).toContain("- app/a.py: class Order:")
    expect(forB).toContain("- app/a.py: class Other:")
  })

  test("a definition in a deleted file no rule includes is listed", async () => {
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([rule(true)]),
      "lib/a.py": "class Order:\n    pass\n",
      "app/__init__.py": "",
    })
    await stubAgentCli(root, "claude")
    await rm(path.join(root, "lib/a.py"))
    await writeFile(path.join(root, "app/b.py"), "class Order:\n    pass\n")
    await git(root, "add", "-A")
    await git(root, "commit", "-q", "-m", "move Order")
    await run(root, "--from-ref", "HEAD~1", "--to-ref", "HEAD", "--llm")
    const forB = (await stubStdin(root, "claude")).find((prompt) => prompt.includes("## File: app/b.py"))
    expect(forB).toContain("- lib/a.py: class Order:")
  })

  test("the 60-line cap counts only other files' definitions", async () => {
    const many = Array.from({ length: 61 }, (_, index) => `def f${index}():\n    pass\n`).join("")
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([rule(true)]),
      "app/a.py": many,
      "app/b.py": "class Order:\n    pass\n",
    })
    await stubAgentCli(root, "claude")
    // a.py is rewritten, losing 61 definitions, and takes Order from b.py.
    await writeFile(path.join(root, "app/a.py"), "class Order:\n    pass\n")
    await writeFile(path.join(root, "app/b.py"), "x = 1\n")
    await git(root, "add", "-A")
    await git(root, "commit", "-q", "-m", "rewrite")
    await run(root, "--from-ref", "HEAD~1", "--to-ref", "HEAD", "--llm")
    const forA = (await stubStdin(root, "claude")).find((prompt) => prompt.includes("## File: app/a.py"))
    expect(forA).toContain("- app/b.py: class Order:")
  })
})

// Both leads, 0.19.0: a path rule covers a deleted file in a git hook and in CI too.
describe("rulecast run: a deleted file a path rule covers", () => {
  const API = "src/client/api.ts"
  const rules = (stdout: string) =>
    JSON.parse(stdout).findings.map((finding: { rule: string; file: string }) => `${finding.rule} ${finding.file}`)

  test("staged (pre-commit): git rm alone is a finding", async () => {
    const root = await createFixture()
    await git(root, "rm", "-q", API)
    const result = await run(root, "--format", "json")
    expect(rules(result.stdout)).toEqual([`frontend/no-generated-edits ${API}`])
  })

  test("--from-ref (CI): a branch that deletes the file", async () => {
    const root = await createFixture()
    await git(root, "checkout", "-q", "-b", "feature")
    await git(root, "rm", "-q", API)
    await git(root, "commit", "-q", "-m", "drop the client")
    const result = await run(root, "--from-ref", "main", "--to-ref", "feature", "--format", "json")
    expect(rules(result.stdout)).toEqual([`frontend/no-generated-edits ${API}`])
  })

  test("--all-files and --files judge what is there: no deletions", async () => {
    const root = await createFixture()
    await rm(path.join(root, API))
    expect(rules((await run(root, "--all-files", "--format", "json")).stdout)).toEqual([
      "backend/no-httpexception app/services/users.py",
    ])
  })
})
