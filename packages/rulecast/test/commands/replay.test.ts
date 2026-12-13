import { mkdir, readdir, readFile, realpath, utimes, writeFile } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { runCli } from "../helpers/cli"
import { localConfig } from "../helpers/config"
import { createFixture, fixtureFiles, fixtureRules } from "../helpers/fixture"
import { createRepo } from "../helpers/git"
import { TEST_HOME, testEnv } from "../helpers/home"
import { stubAgentCli } from "../helpers/llm"
import { transcriptsFor } from "../helpers/transcripts"

const replay = async (root: string, ...argv: string[]) =>
  runCli(root, ["replay", "claude-code", ...argv], "", { ...testEnv, CLAUDE_CONFIG_DIR: await transcriptsFor(root) })

describe("rulecast replay claude-code", () => {
  test("judges each edit and each turn from the transcript, and counts what the rules would have done", async () => {
    const root = await createFixture()
    const result = await replay(root, "--format", "json")
    expect(result).toMatchObject({ code: 0, stderr: "" })
    const document = JSON.parse(result.stdout)
    expect(document).toMatchObject({ sessions: 1, edits: 4, turns: 3, unknownEdits: 1, skippedRules: [], errors: [] })
    expect(document.rules).toEqual([
      {
        rule: "backend/no-httpexception",
        severity: "error",
        edits: 3,
        editsFired: 2,
        turns: 2,
        turnsFired: 1,
        wouldBlock: 1,
      },
      {
        rule: "frontend/no-generated-edits",
        severity: "warning",
        edits: 1,
        editsFired: 1,
        turns: 1,
        turnsFired: 1,
        wouldBlock: 0,
      },
    ])
    const where = (finding: { agent: string; turn: number; stage: string; file: string; line: number }) =>
      `${finding.agent} ${finding.turn} ${finding.stage} ${finding.file}:${finding.line}`
    // The 404 was there before the session: never the agent's.
    expect(document.findings.map(where).sort()).toEqual(
      [
        "a1 0 edit src/client/api.ts:1",
        "a1 0 turn src/client/api.ts:1",
        "main 0 edit app/services/orders.py:1",
        "main 0 edit app/services/users.py:2",
        "main 0 turn app/services/orders.py:1",
        "main 0 turn app/services/users.py:2",
      ].sort(),
    )
    expect(document.findings).toContainEqual(
      expect.objectContaining({
        session: "session",
        rule: "backend/no-httpexception",
        message: "app/services/users.py:2 raises HTTPException(500). Raise a domain exception.",
      }),
    )
  })

  test("the terminal table, and what a transcript cannot show", async () => {
    const root = await createFixture()
    const result = await replay(root)
    expect(result.stdout).toContain("1 session: 4 edits and 3 turns judged, 1 more edits not")
    expect(result.stdout).toMatch(/backend\/no-httpexception\s+2 of 3\s+1 of 2\s+1/)
    expect(result.stdout).toContain("Edits made through Bash are not in a transcript")
  })

  test("--rule judges only that rule; a rule whose tool needs the files on disk is named, not run", async () => {
    const script = {
      id: "local/script",
      name: "A script",
      files: "^app/services/",
      detect: { command: { run: ["true"] } },
      message: "{{file}} script",
    }
    const root = await createRepo({ ...fixtureFiles, ".rulecast-config.yaml": localConfig([...fixtureRules, script]) })
    const only = JSON.parse((await replay(root, "--rule", "frontend/no-generated-edits", "--format", "json")).stdout)
    expect(only.rules.map((rule: { rule: string }) => rule.rule)).toEqual(["frontend/no-generated-edits"])
    const all = JSON.parse((await replay(root, "--format", "json")).stdout)
    expect(all.skippedRules).toEqual(["local/script"])
  })

  describe("llm rules", () => {
    beforeEach(() => vi.stubEnv("PATH", "/usr/bin:/bin"))
    afterEach(() => vi.unstubAllEnvs())

    const judgement = {
      id: "backend/judgement",
      name: "Judgement",
      files: "^app/services/.*\\.py$",
      detect: { llm: { model: "haiku", question: "Does this need judgement? Report each offending line." } },
      message: "{{file}}:{{line}} needs judgement. {{reason}}",
    }

    test("are left out unless asked for, and --llm says what they would cost before --yes runs them", async () => {
      const root = await createRepo({ ...fixtureFiles, ".rulecast-config.yaml": localConfig([judgement]) })
      await stubAgentCli(root, "claude")
      const without = JSON.parse((await replay(root, "--format", "json")).stdout)
      expect(without.rules).toEqual([])
      // Verify only, as at a stop: turn 0 judges users.py and orders.py, turn 1 users.py.
      expect(JSON.parse((await replay(root, "--llm", "--format", "json")).stdout)).toEqual({ estimate: { calls: 3 } })
      expect(await readdir(path.join(root, "claude.calls"))).toEqual([])
      const run = JSON.parse((await replay(root, "--llm", "--yes", "--format", "json")).stdout)
      expect(await readdir(path.join(root, "claude.calls"))).toHaveLength(3)
      expect(run.rules[0]).toMatchObject({ rule: "backend/judgement", turns: 2 })
    })
  })

  test("usage errors", async () => {
    const root = await createFixture()
    for (const argv of [
      [],
      ["claude-code", "--yes"],
      ["claude-code", "--sessions", "0"],
      ["claude-code", "--rule", "nope"],
    ]) {
      const result = await runCli(root, ["replay", ...argv])
      expect(result.code, argv.join(" ")).toBe(2)
    }
  })
})

test("a container rule is named, not run: it judges against ranges measured before the session", async () => {
  const container = {
    id: "local/container",
    name: "Container",
    files: "^app/services/",
    scope: "container",
    detect: { "ast-grep": { language: "python", rule: { kind: "function_definition" } } },
    message: "{{file}}:{{line}} container",
  }
  const root = await createRepo({ ...fixtureFiles, ".rulecast-config.yaml": localConfig([...fixtureRules, container]) })
  const document = JSON.parse((await replay(root, "--format", "json")).stdout)
  expect(document.skippedRules).toEqual(["local/container"])
})

describe("rulecast replay codex", () => {
  test("judges native rollout successes and prompt turns, excludes failed and unknown edits, filters cwd and limits sessions", async () => {
    const root = await createFixture()
    const home = path.join(root, "codex-home")
    const sessions = path.join(home, "sessions/2026/12/13")
    const archived = path.join(home, "archived_sessions")
    await mkdir(sessions, { recursive: true })
    await mkdir(archived, { recursive: true })
    const transcript = (
      await readFile(path.join(import.meta.dirname, "../fixtures/codex-rollout.jsonl"), "utf8")
    ).replaceAll("/project", await realpath(root))
    const latest = path.join(sessions, "native.jsonl")
    await writeFile(latest, transcript)
    await utimes(latest, 20, 20)
    const old = path.join(archived, "old.jsonl")
    await writeFile(old, transcript.replaceAll("11111111-1111-4111-8111-111111111111", "older"))
    await utimes(old, 10, 10)
    await writeFile(path.join(sessions, "foreign.jsonl"), transcript.replaceAll(await realpath(root), `${root}-other`))
    await writeFile(
      path.join(sessions, "compaction.jsonl"),
      JSON.stringify({
        type: "session_meta",
        payload: { id: "compaction", cwd: await realpath(root), source: { subagent: "compact" } },
      }),
    )
    const before = await readdir(TEST_HOME, { recursive: true })
    const env = { ...testEnv, CODEX_HOME: home }
    const result = await runCli(root, ["replay", "codex", "--sessions", "1", "--format", "json"], "", env)
    expect(result).toMatchObject({ code: 0, stderr: "", warmed: [] })
    const document = JSON.parse(result.stdout)
    expect(document).toMatchObject({ sessions: 1, edits: 2, turns: 2, unknownEdits: 2, errors: [] })
    expect(document.rules).toEqual([
      {
        rule: "backend/no-httpexception",
        severity: "error",
        edits: 2,
        editsFired: 1,
        turns: 2,
        turnsFired: 1,
        wouldBlock: 1,
      },
    ])
    expect(document.findings.map((finding: { file: string }) => finding.file)).toEqual([
      "app/services/orders.py",
      "app/services/orders.py",
    ])
    const terminal = await runCli(root, ["replay", "codex", "--sessions", "1"], "", env)
    expect(terminal.stdout).toContain("including supported shell-invoked patches")
    expect(terminal.stdout).toContain("Other shell edits cannot be reconstructed")
    expect(terminal.stdout).not.toContain("Edits made through Bash are not in a transcript")
    const all = await runCli(root, ["replay", "codex", "--format", "json"], "", env)
    expect(JSON.parse(all.stdout)).toMatchObject({ sessions: 2, edits: 4, turns: 4, unknownEdits: 4 })
    expect((await readdir(TEST_HOME, { recursive: true })).sort()).toEqual(before.sort())
  })

  test("does not attribute first-seen Add overwrites to a new file, but judges later known changes and recreation", async () => {
    const root = await createRepo({ ...fixtureFiles, "app/services/orders.py": "raise HTTPException(404)\npass\n" })
    const home = path.join(root, "codex-home")
    const sessions = path.join(home, "sessions")
    await mkdir(sessions, { recursive: true })
    const patches = [
      "*** Add File: app/services/orders.py\n+raise HTTPException(404)\n+pass",
      "*** Update File: app/services/orders.py\n@@\n raise HTTPException(404)\n-pass\n+raise HTTPException(500)",
      "*** Delete File: app/services/orders.py",
      "*** Add File: app/services/orders.py\n+raise HTTPException(400)",
    ]
    const records = [
      { type: "session_meta", payload: { id: "overwrite", cwd: await realpath(root), source: "cli" } },
      ...patches.flatMap((patch, index) => [
        { type: "event_msg", payload: { type: "user_message", message: "Edit" } },
        {
          type: "response_item",
          payload: {
            type: "custom_tool_call",
            name: "apply_patch",
            call_id: String(index),
            input: `*** Begin Patch\n${patch}\n*** End Patch`,
          },
        },
        {
          type: "response_item",
          payload: {
            type: "custom_tool_call_output",
            call_id: String(index),
            output: "Exit code: 0\nOutput:\nSuccess",
          },
        },
      ]),
    ]
    await writeFile(path.join(sessions, "overwrite.jsonl"), records.map((record) => JSON.stringify(record)).join("\n"))
    const result = await runCli(root, ["replay", "codex", "--format", "json"], "", { ...testEnv, CODEX_HOME: home })
    expect(result).toMatchObject({ code: 0, stderr: "" })
    const document = JSON.parse(result.stdout)
    expect(document).toMatchObject({ sessions: 1, edits: 3, unknownEdits: 1, errors: [] })
    expect(document.findings).toHaveLength(4)
    expect(document.findings.every((finding: { message: string }) => !finding.message.includes("404"))).toBe(true)
    for (const code of ["500", "400"]) {
      expect(document.findings).toContainEqual(
        expect.objectContaining({ stage: "edit", message: expect.stringContaining(code) }),
      )
      expect(document.findings).toContainEqual(
        expect.objectContaining({ stage: "turn", message: expect.stringContaining(code) }),
      )
    }
  })

  test("requires explicit consent before metered replay and leaves it out by default", async () => {
    const root = await createRepo({
      ...fixtureFiles,
      ".rulecast-config.yaml": localConfig([
        {
          id: "backend/judgement",
          name: "Judgement",
          files: "^app/services/.*\\.py$",
          detect: { llm: { model: "haiku", question: "Report offending lines." } },
          message: "{{file}}:{{line}} {{reason}}",
        },
      ]),
    })
    const home = path.join(root, "codex-home")
    await mkdir(path.join(home, "sessions"), { recursive: true })
    await writeFile(
      path.join(home, "sessions/native.jsonl"),
      (await readFile(path.join(import.meta.dirname, "../fixtures/codex-rollout.jsonl"), "utf8")).replaceAll(
        "/project",
        await realpath(root),
      ),
    )
    const env = { ...testEnv, CODEX_HOME: home }
    const without = await runCli(root, ["replay", "codex", "--format", "json"], "", env)
    expect(JSON.parse(without.stdout).rules).toEqual([])
    const estimate = await runCli(root, ["replay", "codex", "--llm", "--format", "json"], "", env)
    expect(estimate).toMatchObject({ code: 0, stderr: "" })
    expect(JSON.parse(estimate.stdout)).toEqual({ estimate: { calls: 2 } })
  })
})

describe("rulecast replay pi", () => {
  test("judges native active-branch successes conservatively, filters cwd before limits, and leaves files and stats unchanged", async () => {
    const root = await createFixture()
    const agentDir = path.join(root, "pi-agent")
    const sessions = path.join(agentDir, "sessions", `--${(await realpath(root)).slice(1).replaceAll("/", "-")}--`)
    await mkdir(sessions, { recursive: true })
    const transcript = (
      await readFile(path.join(import.meta.dirname, "../fixtures/pi-session.jsonl"), "utf8")
    ).replaceAll("/project", await realpath(root))
    const latest = path.join(sessions, "native.jsonl")
    await writeFile(latest, transcript)
    await utimes(latest, 20, 20)
    const old = path.join(sessions, "old.jsonl")
    await writeFile(old, transcript.replace('"id": "pi-native"', '"id": "older"'))
    await utimes(old, 10, 10)
    await writeFile(path.join(sessions, "foreign.jsonl"), transcript.replaceAll(await realpath(root), `${root}-other`))
    const env = { ...testEnv, PI_CODING_AGENT_DIR: agentDir }
    const statsBefore = await runCli(root, ["stats", "--format", "json"], "", env)
    const homeBefore = await readdir(TEST_HOME, { recursive: true })
    const usersBefore = await readFile(path.join(root, "app/services/users.py"), "utf8")
    const result = await runCli(root, ["replay", "pi", "--sessions", "1", "--format", "json"], "", env)
    expect(result).toMatchObject({ code: 0, stderr: "", warmed: [] })
    const document = JSON.parse(result.stdout)
    expect(document).toMatchObject({ sessions: 1, edits: 2, turns: 2, unknownEdits: 3, errors: [] })
    expect(document.rules).toEqual([
      {
        rule: "backend/no-httpexception",
        severity: "error",
        edits: 2,
        editsFired: 2,
        turns: 2,
        turnsFired: 2,
        wouldBlock: 2,
      },
    ])
    expect(document.findings).toHaveLength(4)
    expect(document.findings.every((finding: { message: string }) => !finding.message.includes("404"))).toBe(true)
    expect(new Set(document.findings.map((finding: { agent: string }) => finding.agent))).toEqual(new Set(["main"]))
    const terminal = await runCli(root, ["replay", "pi", "--sessions", "1"], "", env)
    expect(terminal.stdout).toContain("Recorded successful native write/edit calls on the active session branch")
    const all = await runCli(root, ["replay", "pi", "--format", "json"], "", env)
    expect(JSON.parse(all.stdout)).toMatchObject({ sessions: 2, edits: 4, turns: 4, unknownEdits: 6 })
    expect(await runCli(root, ["stats", "--format", "json"], "", env)).toEqual(statsBefore)
    expect((await readdir(TEST_HOME, { recursive: true })).sort()).toEqual(homeBefore.sort())
    expect(await readFile(path.join(root, "app/services/users.py"), "utf8")).toBe(usersBefore)
    expect(await readFile(latest, "utf8")).toBe(transcript)
  })

  test("normalizes recorded native paths before attributing findings without reading today's source", async () => {
    const root = await realpath(await createFixture())
    const sessions = path.join(root, "recorded-sessions")
    await mkdir(sessions)
    const records = (await readFile(path.join(import.meta.dirname, "../fixtures/pi-session.jsonl"), "utf8"))
      .replaceAll("/project", root)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    const name = "app/services/user names.py"
    records.find((record) => record.message?.content?.[0]?.id === "read-users").message.content[0].arguments.path =
      `@~/${name.replace(" ", "\u00a0")}`
    records.find((record) => record.message?.content?.[0]?.id === "batch").message.content[0].arguments.path =
      pathToFileURL(path.join(root, name)).href
    await writeFile(path.join(sessions, "native.jsonl"), records.map((record) => JSON.stringify(record)).join("\n"))
    const result = await runCli(root, ["replay", "pi", "--session-dir", sessions, "--format", "json"], "", {
      ...testEnv,
      HOME: root,
    })
    expect(result).toMatchObject({ code: 0, stderr: "" })
    const document = JSON.parse(result.stdout)
    expect(document).toMatchObject({ edits: 2, unknownEdits: 3, errors: [] })
    expect(document.findings.filter((finding: { file: string }) => finding.file === name)).toEqual([
      expect.objectContaining({ file: name, stage: "edit", line: 2, message: expect.stringContaining("500") }),
      expect.objectContaining({ file: name, stage: "turn", line: 2, message: expect.stringContaining("500") }),
    ])
    expect(document.findings.every((finding: { message: string }) => !finding.message.includes("404"))).toBe(true)
  })

  test("accepts custom native storage and requires explicit consent for metered replay", async () => {
    const root = await createRepo({
      ...fixtureFiles,
      ".rulecast-config.yaml": localConfig([
        {
          id: "backend/judgement",
          name: "Judgement",
          files: "^app/services/.*\\.py$",
          detect: { llm: { model: "haiku", question: "Report offending lines." } },
          message: "{{file}}:{{line}} {{reason}}",
        },
      ]),
    })
    const sessions = path.join(root, "custom-sessions")
    await mkdir(sessions)
    await writeFile(
      path.join(sessions, "native.jsonl"),
      (await readFile(path.join(import.meta.dirname, "../fixtures/pi-session.jsonl"), "utf8")).replaceAll(
        "/project",
        await realpath(root),
      ),
    )
    const args = ["replay", "pi", "--session-dir", sessions, "--format", "json"]
    const without = await runCli(root, args)
    expect(without).toMatchObject({ code: 0, stderr: "" })
    expect(JSON.parse(without.stdout).rules).toEqual([])
    const estimate = await runCli(root, [...args, "--llm"])
    expect(estimate).toMatchObject({ code: 0, stderr: "", warmed: [] })
    expect(JSON.parse(estimate.stdout)).toEqual({ estimate: { calls: 2 } })
    const viaEnv = await runCli(root, ["replay", "pi", "--llm", "--format", "json"], "", {
      ...testEnv,
      PI_CODING_AGENT_SESSION_DIR: sessions,
    })
    expect(JSON.parse(viaEnv.stdout)).toEqual({ estimate: { calls: 2 } })
    expect((await runCli(root, ["replay", "codex", "--session-dir", sessions])).code).toBe(2)
  })
})
