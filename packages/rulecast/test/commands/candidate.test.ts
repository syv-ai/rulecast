import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { describe, expect, test } from "vitest"

import { runCli } from "../helpers/cli"
import { localConfig } from "../helpers/config"
import { fixtureFiles, fixtureRules } from "../helpers/fixture"
import { createRepo, git } from "../helpers/git"
import { testEnv } from "../helpers/home"
import { claudeCodePayload } from "../helpers/payloads"
import { stopVerdict } from "../helpers/stop"
import { transcriptsFor } from "../helpers/transcripts"

/**
 * A `severity: candidate` rule is backtested and delivers nothing: on no hook, `run`, `fix`,
 * commit-msg or baseline path is it selected, while `test --history` reports for it what the same
 * rule as a warning would.
 */

const PY = "app/a.py"
const DOC = "# Conventions\n\n## Todos\nNo TODO comments.\n"

const candidate = (extra: Record<string, unknown> = {}) => ({
  id: "no-todo",
  name: "No TODO comments",
  severity: "candidate",
  files: "^app/.*\\.py$",
  stages: ["touch", "edit", "verify"],
  detect: { regex: { pattern: "TODO", fix: "DONE" } },
  message: "{{file}}:{{line}} has a TODO",
  context: ["@docs/conventions.md#todos"],
  examples: { bad: [{ path: PY, code: "# TODO\n", fixed: "# DONE\n" }], good: [{ path: PY, code: "x = 1\n" }] },
  ...extra,
})

const repo = (rules: Record<string, unknown>[], files: Record<string, string> = {}) =>
  createRepo({
    ".rulecast-config.yaml": localConfig(rules),
    "docs/conventions.md": DOC,
    [PY]: "x = 1\n",
    ...files,
  })

function hook(root: string, name: string, file?: string) {
  const payload = claudeCodePayload(name, { root, file, sessionId: "s1" })
  return runCli(root, ["hook", "claude-code"], JSON.stringify(payload))
}

describe("a candidate delivers nothing", () => {
  test("a read, an edit and the stop through the hook", async () => {
    const root = await repo([candidate()])
    expect(await hook(root, "post-tool-use.read.complete", PY)).toMatchObject({ code: 0, stdout: "" })
    await writeFile(path.join(root, PY), "x = 1  # TODO\n")
    expect(await hook(root, "post-tool-use.edit", PY)).toMatchObject({ code: 0, stdout: "" })
    expect(stopVerdict((await hook(root, "stop")).stdout).decision).toBeUndefined()
  })

  test("a subagent's start is not handed the docs only a candidate cites", async () => {
    const root = await repo([candidate()])
    expect(await hook(root, "subagent-start")).toMatchObject({ code: 0, stdout: "" })
  })

  test("commit-msg passes a message it would flag", async () => {
    const commitMsg = candidate({ files: undefined, stages: ["commit-msg"], examples: undefined })
    delete (commitMsg.detect.regex as { fix?: string }).fix
    const root = await repo([commitMsg])
    await writeFile(path.join(root, "msg.txt"), "feat: x\n\nTODO later\n")
    const result = await runCli(root, ["run", "--commit-msg", "msg.txt"])
    expect(result.code).toBe(0)
    expect(result.stdout).not.toContain("has a TODO")
  })

  test("run --all-files reports nothing, and run <id> is a usage error", async () => {
    const root = await repo([candidate()], { [PY]: "# TODO\n" })
    const all = await runCli(root, ["run", "--all-files", "--format", "json"])
    expect(all.code).toBe(0)
    expect(JSON.parse(all.stdout).findings).toEqual([])
    const named = await runCli(root, ["run", "no-todo", "--all-files"])
    expect(named.code).toBe(2)
    expect(named.stderr).toContain(
      "no-todo is a candidate: it delivers nothing; rulecast test no-todo --history backtests it",
    )
  })

  test("run --no-llm does not list a metered candidate as skipped", async () => {
    const judge = candidate({
      id: "judge",
      detect: { llm: { model: "haiku", question: "Does it have a TODO? Report each line." } },
      message: "{{file}}:{{line}} {{reason}}",
      stages: ["verify"],
      context: undefined,
      examples: undefined,
    })
    const root = await repo([judge])
    const result = await runCli(root, ["run", "--all-files", "--no-llm", "--format", "json"])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout).skipped).toEqual([])
  })

  test("fix applies nothing, and fix <id> is a usage error", async () => {
    const root = await repo([candidate()], { [PY]: "# TODO\n" })
    expect((await runCli(root, ["fix", "--all-files"])).code).toBe(0)
    expect(await readFile(path.join(root, PY), "utf8")).toBe("# TODO\n")
    const named = await runCli(root, ["fix", "no-todo", "--all-files"])
    expect(named.code).toBe(2)
    expect(named.stderr).toContain("no-todo is a candidate: it delivers nothing")
  })

  test("baseline neither records it nor names it as left out", async () => {
    const judge = candidate({
      id: "judge",
      detect: { llm: { model: "haiku", question: "Does it have a TODO? Report each line." } },
      message: "{{file}}:{{line}} {{reason}}",
      stages: ["verify"],
      context: undefined,
      examples: undefined,
    })
    const root = await repo([candidate(), judge], { [PY]: "# TODO\n" })
    const result = await runCli(root, ["baseline", "--no-llm"])
    expect(result.code).toBe(0)
    expect(result.stdout).not.toContain("not in the baseline")
    const stored = JSON.parse(await readFile(path.join(root, ".rulecast/baseline.json"), "utf8"))
    expect(Object.keys(stored.rules ?? {})).toEqual([])
  })
})

describe("a candidate is proven and backtested", () => {
  test("rulecast test runs its examples, and audit proves it", async () => {
    const root = await repo([candidate()])
    const tested = await runCli(root, ["test", "no-todo", "--format", "json"])
    expect(tested.code).toBe(0)
    expect(JSON.parse(tested.stdout).rules[0].status).toBe("passed")
    const audit = JSON.parse((await runCli(root, ["audit", "--format", "json"])).stdout)
    expect(audit.projects[0].rules[0]).toMatchObject({ id: "no-todo", proof: "proven" })
  })

  const ROUTES = "app/api/routes.py"
  const route = (crud: boolean, filler: number) =>
    [
      "def list_users():",
      crud ? "    return crud.fetch_users()" : "    return service.fetch()",
      ...Array.from({ length: filler }, (_, index) => `    log(${index})`),
      "",
    ].join("\n")

  /** An ast-grep rule whose match is the whole function: container and instance scope count apart. */
  const noCrud = (severity: string, scope: string) => ({
    id: "routes/no-crud",
    name: "Routes do not call crud directly",
    severity,
    scope,
    files: "^app/api/",
    detect: {
      "ast-grep": {
        language: "python",
        rule: { kind: "function_definition", has: { pattern: "crud.$FN($$$ARGS)", stopBy: "end" } },
      },
    },
    message: "{{file}}:{{line}} calls crud.{{FN}} from a route",
  })

  /**
   * After the first commit (a route already calling crud): one commit that edits inside that route,
   * which only instance scope calls new, then one that makes a clean route call crud.
   */
  async function history(rule: Record<string, unknown>) {
    const root = await createRepo({ ".rulecast-config.yaml": localConfig([rule]), [ROUTES]: route(true, 4) })
    const commit = async (content: string, subject: string) => {
      await writeFile(path.join(root, ROUTES), content)
      await git(root, "commit", "-q", "-am", subject)
    }
    await commit(route(true, 5), "edits inside the route")
    await commit(route(false, 5), "cleans it")
    await commit(route(true, 5), "breaks it again")
    const result = await runCli(root, ["test", "routes/no-crud", "--history", "--format", "json"])
    expect(result.stderr).toBe("")
    const { commits, commitsFired, findings } = JSON.parse(result.stdout).rules[0].history
    // Commit hashes differ between the two repositories; subjects and lines do not.
    return {
      commits,
      commitsFired,
      findings: findings.map((finding: { subject: string; line: number }) => `${finding.subject}:${finding.line}`),
    }
  }

  test.each(["instance", "container"])("test --history counts as the warning would, scope %s", async (scope) => {
    const promoted = await history(noCrud("warning", scope))
    const backtested = await history(noCrud("candidate", scope))
    expect(backtested).toEqual(promoted)
    expect(promoted.commitsFired).toBe(scope === "container" ? 1 : 2)
  })

  test("replay judges it from transcripts as the rule it would be, which would block nothing", async () => {
    const rules = fixtureRules.map((rule) =>
      rule.id === "backend/no-httpexception" ? { ...rule, severity: "candidate" } : rule,
    )
    const root = await createRepo({ ...fixtureFiles, ".rulecast-config.yaml": localConfig(rules) })
    const env = { ...testEnv, CLAUDE_CONFIG_DIR: await transcriptsFor(root) }
    const result = await runCli(root, ["replay", "claude-code", "--format", "json"], "", env)
    expect(JSON.parse(result.stdout).rules).toContainEqual({
      rule: "backend/no-httpexception",
      severity: "candidate",
      edits: 3,
      editsFired: 2,
      turns: 2,
      turnsFired: 1,
      wouldBlock: 0,
    })
  })
})
