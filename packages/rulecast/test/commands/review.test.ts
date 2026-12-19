import { appendFile, copyFile, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, test } from "vitest"

import { REVIEW_SCHEMA_VERSION } from "../../src/adapters/cli/contract"
import type { ReviewDocument } from "../../src/commands/review"
import { HELD_MIN_TURNS } from "../../src/core/review/effects"
import { FINDINGS_LOG, type FindingsRecord, writeSegment } from "../../src/core/stats/log"
import { runCli } from "../helpers/cli"
import { localConfig } from "../helpers/config"
import { createRepo, git } from "../helpers/git"
import { stateDirFor, TEST_HOME, testEnv } from "../helpers/home"

/**
 * `rulecast review`: proposals from the evidence past the review log's watermark, and the decisions
 * it records there, through the CLI as the skill runs it.
 */
const EXAMPLES = { bad: [{ path: "a.py", code: "x  # TODO\n" }], good: [{ path: "a.py", code: "x\n" }] }
const NO_TODO = {
  id: "no-todo",
  name: "No TODO",
  files: "\\.py$",
  severity: "warning",
  detect: { regex: { pattern: "TODO" } },
  message: "{{file}}:{{line}} has a TODO.",
  examples: EXAMPLES,
}

/** Record times: a day ago and on, a second apart, so every record is within `before`'s 30 days. */
let clock = Date.now() - 24 * 60 * 60 * 1000
const tick = () => {
  clock += 1000
  return new Date(clock).toISOString()
}
/** Records written after an adoption start after it. */
const afterNow = () => {
  clock = Math.max(clock, Date.now() + 1000)
}

type Outcome = "fixed" | "ignored" | "none"

/**
 * One agent turn in session `s`: an edit that reports a TODO in its own file, then the stop, where
 * it is gone (fixed) or still there (and so ignored once the log ends); `none` is a turn with no
 * finding.
 */
function turn(s: string, outcome: Outcome, index: number, p?: string): FindingsRecord[] {
  const file = `f${index}.py`
  const base = { v: 1 as const, s, a: "main", ...(p === undefined ? {} : { p }), files: [file], ign: [] }
  const ran = { "no-todo": [0] }
  const finding = { r: "no-todo", id: `${s}-${index}`, f: file, l: 1, o: "delivered" as const }
  if (outcome === "none") return [{ ...base, at: tick(), ev: "stop", ran, found: [] }]
  return [
    { ...base, at: tick(), ev: "edit", ran, found: [finding] },
    { ...base, at: tick(), ev: "stop", ran, found: outcome === "fixed" ? [] : [finding] },
  ]
}

/** A session of one turn per outcome. */
const session = (s: string, outcomes: Outcome[], p?: string) =>
  outcomes.flatMap((outcome, index) => turn(s, outcome, index, p))

/** The same as `rulecast run --records` writes it: each event a run. */
const asRuns = (records: FindingsRecord[]): FindingsRecord[] =>
  records.map((record) => ({ ...record, a: "cli", ev: "run" }))

/** 6 findings, 2 left in place: a third, over the noise budget. In two sessions, too few to graduate. */
const noisy = (p?: string) => [
  ...session("n1", ["ignored", "fixed", "fixed"], p),
  ...session("n2", ["ignored", "fixed", "fixed"], p),
]

async function log(root: string, records: FindingsRecord[]): Promise<void> {
  await mkdir(stateDirFor(root), { recursive: true })
  await appendFile(
    path.join(stateDirFor(root), FINDINGS_LOG),
    records.map((item) => `${JSON.stringify(item)}\n`).join(""),
  )
}

const repo = (rules: Record<string, unknown>[] = [NO_TODO], files: Record<string, string> = {}) =>
  createRepo({ ".rulecast-config.yaml": localConfig(rules), "a.py": "x = 1\n", ...files })

const review = (cwd: string, ...flags: string[]) => runCli(cwd, ["review", ...flags])

async function report(cwd: string, ...flags: string[]): Promise<ReviewDocument> {
  const result = await review(cwd, "--format", "json", ...flags)
  expect(result).toMatchObject({ code: 0 })
  return JSON.parse(result.stdout)
}

/** The report saved where the skill saves it, for `--done`. */
async function saved(document: ReviewDocument): Promise<string> {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "rulecast-review-")), "report.json")
  await writeFile(file, JSON.stringify(document))
  return file
}

async function reviewLog(root: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(path.join(root, ".rulecast", "review.jsonl"), "utf8").catch(() => "")
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line))
}

const kinds = (document: ReviewDocument, index = 0) =>
  document.projects[index]!.proposals.map(({ kind, rule, from, to }) => `${kind} ${rule} ${from}→${to}`)

describe("rulecast review", () => {
  test("a rule over the noise budget is proposed for demotion, with the documented shape", async () => {
    const root = await repo()
    await log(root, noisy())
    const document = await report(root)
    expect(REVIEW_SCHEMA_VERSION).toBe(2)
    expect(document).toMatchObject({ schemaVersion: REVIEW_SCHEMA_VERSION, sources: [], sourceMarks: {} })
    expect(document.projects).toHaveLength(1)
    const [project] = document.projects
    expect(project).toMatchObject({
      root: ".",
      sources: [{ label: "local", records: 12, skipped: 0 }],
      evidence: { records: 12, corrections: 0, agentTurns: 6 },
      adopted: [],
    })
    expect(kinds(document)).toEqual(["demote no-todo warning→off"])
    expect(project!.proposals[0]!.evidence).toEqual({
      agentFindings: 6,
      leftOrSilenced: 2,
      effectiveFalsePositiveRate: 0.3333,
    })
    expect(Object.keys(project!.marks)).toEqual(["session:.:n1", "session:.:n2"])

    const terminal = await review(root)
    expect(terminal.code).toBe(0)
    expect(terminal.stdout).toContain("demote\n  no-todo warning → off")
    expect(terminal.stdout).toContain("Next: /rulecast:review walks you through these")
  })

  test("nothing to review: a report all the same, exit 0, no next step", async () => {
    const root = await repo()
    const result = await review(root)
    expect(result).toMatchObject({ code: 0 })
    expect(result.stdout).toContain("nothing to propose")
    expect(result.stdout).not.toContain("Next:")
  })

  test("one of anything is singular in the terminal", async () => {
    const root = await repo()
    await log(root, session("s1", ["none"]))
    const correction = {
      s: "s1",
      turnAt: new Date().toISOString(),
      sentence: "x",
      outcome: "declined",
      rule: null,
      layer: null,
    }
    expect((await review(root, "--record-correction", JSON.stringify(correction))).code).toBe(0)
    expect((await review(root)).stdout).toContain(
      "not yet reviewed: 1 record over 1 agent turn, 1 correction (local 1)",
    )
  })

  test("nested configs with the same rule: two projects, distinct ids, and each decision in its own log", async () => {
    const root = await repo([NO_TODO], { "backend/.rulecast-config.yaml": localConfig([NO_TODO]), "backend/a.py": "" })
    const backend = path.join(root, "backend")
    await log(root, noisy("."))
    await log(backend, noisy("backend"))
    const document = await report(root)
    expect(document.projects.map((project) => project.root)).toEqual([".", "backend"])
    expect(kinds(document, 0)).toEqual(kinds(document, 1))
    const [top, nested] = document.projects.map((project) => project.proposals[0]!.id)
    expect(top).not.toBe(nested)

    expect((await review(root, "--adopt", top!)).code).toBe(0)
    expect((await review(root, "--decline", nested!)).code).toBe(0)
    expect((await reviewLog(root)).map((event) => [event.ev, event.proposal])).toEqual([["adopted", top]])
    expect((await reviewLog(backend)).map((event) => [event.ev, event.proposal])).toEqual([["declined", nested]])

    expect((await review(root, "--done", await saved(document))).code).toBe(0)
    const marked = (events: Record<string, unknown>[]) => events.filter((event) => event.ev === "reviewed")
    expect(marked(await reviewLog(root))).toEqual([expect.objectContaining({ keys: document.projects[0]!.marks })])
    expect(marked(await reviewLog(backend))).toEqual([expect.objectContaining({ keys: document.projects[1]!.marks })])
  })

  test("the same records collected twice count once, and the JSON is the same", async () => {
    const root = await repo()
    await log(root, noisy())
    const dir = await mkdtemp(path.join(tmpdir(), "rulecast-ci-"))
    await writeSegment(dir, asRuns(session("run:feat", ["fixed"])))
    await copyFile(path.join(stateDirFor(root), FINDINGS_LOG), path.join(dir, FINDINGS_LOG))
    const once = await report(root, "--from", dir)
    const twice = await report(root, "--from", dir, "--from", path.relative(root, dir))
    expect(twice).toEqual(once)
    expect(once.projects[0]!.evidence.records).toBe(14)
    expect(once.projects[0]!.sources.map((source) => source.label)).toEqual(["local", dir])
  })

  test("--done marks exactly what the report showed: later evidence, however old, stays unreviewed", async () => {
    const root = await repo()
    await log(root, noisy())
    const dir = await mkdtemp(path.join(tmpdir(), "rulecast-ci-"))
    await writeSegment(dir, asRuns(session("run:a", ["fixed"])))
    const file = await saved(await report(root, "--from", dir))
    // Arrives after the report, from a job that ran before it.
    const late = asRuns(session("run:b", ["ignored"])).map((record) => ({
      ...record,
      at: new Date(Date.parse(record.at) - 7 * 24 * 60 * 60 * 1000).toISOString(),
    }))
    await writeSegment(dir, late)
    await log(root, session("after", ["fixed"]))
    expect((await review(root, "--done", file)).code).toBe(0)

    const next = await report(root, "--from", dir)
    expect(next.projects[0]!.evidence).toEqual({ records: 4, corrections: 0, agentTurns: 1 })
    expect(next.projects[0]!.proposals).toEqual([])
  })

  test("an adopted demotion holds once enough agent turns show fewer ignored findings", async () => {
    const root = await repo()
    await log(root, noisy())
    const [demote] = (await report(root)).projects[0]!.proposals
    const adopted = await review(root, "--adopt", demote!.id)
    expect(adopted).toMatchObject({
      code: 0,
      stdout: expect.stringContaining("effectiveFalsePositiveRate before: 0.3333\n"),
    })
    expect((await reviewLog(root))[0]).toMatchObject({
      ev: "adopted",
      proposal: demote!.id,
      kind: "demote",
      rule: "no-todo",
      metric: "effectiveFalsePositiveRate",
      expected: "down",
      before: 2 / 6,
    })

    afterNow()
    await log(root, session("a", ["fixed", "fixed", "none", "none", "none"]))
    const early = (await report(root)).projects[0]!.adopted
    // The log keeps the exact ratio; the report rounds it to four decimals (D48).
    expect(early).toEqual([
      expect.objectContaining({ proposal: demote!.id, turns: 5, before: 0.3333, held: null, now: null }),
    ])
    expect((await review(root)).stdout).toContain(`not yet (5 of ${HELD_MIN_TURNS} agent turns since)`)

    await log(root, session("b", Array<Outcome>(HELD_MIN_TURNS - 5).fill("none")))
    const later = (await report(root)).projects[0]!.adopted
    expect(later).toEqual([expect.objectContaining({ turns: HELD_MIN_TURNS, now: 0, held: true })])
  })

  test("an adopted repair holds once it is no longer proposed", async () => {
    const unproven = { ...NO_TODO, examples: { bad: EXAMPLES.bad } }
    const root = await repo([unproven])
    const [repair] = (await report(root)).projects[0]!.proposals
    expect(repair).toMatchObject({ kind: "repair", rule: "no-todo", from: "unproven", to: "proven" })
    expect((await review(root, "--adopt", repair!.id)).code).toBe(0)
    expect((await report(root)).projects[0]!.adopted).toEqual([
      expect.objectContaining({ kind: "repair", before: null, held: null }),
    ])

    await writeFile(path.join(root, ".rulecast-config.yaml"), localConfig([NO_TODO]))
    const fixed = (await report(root)).projects[0]!
    expect(fixed.proposals).toEqual([])
    expect(fixed.adopted).toEqual([expect.objectContaining({ kind: "repair", held: true })])
    expect((await review(root)).stdout).toContain(`repair no-todo: held (the problem is gone)  [${repair!.id}]`)
  })

  test("an adopted repair, then declined, does not hold while its problem persists (D50)", async () => {
    const root = await repo([{ ...NO_TODO, examples: { bad: EXAMPLES.bad } }])
    const [repair] = (await report(root)).projects[0]!.proposals
    expect((await review(root, "--adopt", repair!.id)).code).toBe(0)
    expect((await review(root, "--decline", repair!.id)).code).toBe(0)
    const after = (await report(root)).projects[0]!
    expect(after.proposals).toEqual([])
    expect(after.adopted).toEqual([expect.objectContaining({ kind: "repair", held: null })])
    expect((await review(root)).stdout).toContain(`repair no-todo: not yet (the problem persists)  [${repair!.id}]`)
  })

  test("a declined proposal is not proposed again; an unknown id is a usage error", async () => {
    const root = await repo()
    await log(root, noisy())
    const [demote] = (await report(root)).projects[0]!.proposals
    expect((await review(root, "--decline", demote!.id)).code).toBe(0)
    expect((await report(root)).projects[0]!.proposals).toEqual([])
    for (const flag of ["--adopt", "--decline"]) {
      expect(await review(root, flag, "000000000000")).toMatchObject({
        code: 2,
        stderr: expect.stringContaining('no proposal "000000000000"'),
      })
    }
  })

  test("--record-correction: counted in the next review; one its outcome does not allow is a usage error", async () => {
    const root = await repo([NO_TODO], { "backend/.rulecast-config.yaml": localConfig([NO_TODO]) })
    const correction = {
      s: "x",
      turnAt: new Date().toISOString(),
      sentence: "No TODO comments in shipped code.",
      outcome: "existing",
      rule: "no-todo",
      layer: null,
    }
    expect((await review(root, "--record-correction", JSON.stringify(correction))).code).toBe(0)
    expect((await review(root, "--record-correction", JSON.stringify(correction), "--project", "backend")).code).toBe(0)
    expect(await reviewLog(root)).toEqual([{ v: 1, ev: "correction", at: expect.any(String), p: ".", ...correction }])
    expect(await reviewLog(path.join(root, "backend"))).toEqual([
      expect.objectContaining({ ev: "correction", p: "backend" }),
    ])

    const document = await report(root)
    expect(document.projects.map((project) => project.evidence.corrections)).toEqual([1, 1])
    // A correction an existing rule covers: its layer let the mistake through.
    expect(kinds(document)).toEqual(["graduate no-todo detector→external"])

    for (const invalid of [
      { ...correction, outcome: "rule" },
      { ...correction, p: "." },
      { ...correction, turnAt: "yesterday" },
    ]) {
      expect(await review(root, "--record-correction", JSON.stringify(invalid))).toMatchObject({
        code: 2,
        stderr: expect.stringContaining("--record-correction"),
      })
    }
    expect(await review(root, "--record-correction", "{")).toMatchObject({ code: 2 })
    expect(await reviewLog(root)).toHaveLength(1)
  })

  test("nested configs list the workspace's transcripts once; --done marks them in the topmost log", async () => {
    const root = await repo([NO_TODO], { "backend/.rulecast-config.yaml": localConfig([NO_TODO]) })
    const launched = (await realpath(root)).replace(/[^A-Za-z0-9]/g, "-")
    const transcript = path.join(TEST_HOME, ".claude", "projects", launched, "c1.jsonl")
    await mkdir(path.dirname(transcript), { recursive: true })
    await writeFile(transcript, `${JSON.stringify({ type: "user" })}\n${JSON.stringify({ type: "user" })}\n`)

    const document = await report(path.join(root, "backend"))
    expect(document.projects.map((project) => project.root)).toEqual(["backend"])
    const all = await report(root)
    expect(all.projects).toHaveLength(2)
    // Neither line is the developer's: listed, so --done moves its cursor, but nothing to mine.
    expect(all.sources).toEqual([
      {
        kind: "transcript",
        id: "transcript:claude-code:c1",
        harness: "claude-code",
        session: "c1",
        path: transcript,
        fromLine: 0,
        lines: 2,
        developerTurns: 0,
        chars: 0,
      },
    ])
    expect(all.sourceMarks).toEqual({ "transcript:claude-code:c1": 2 })

    // Run from the nested project, the marks still go to the topmost config's log.
    expect((await review(path.join(root, "backend"), "--done", await saved(document))).code).toBe(0)
    expect(await reviewLog(root)).toEqual([
      expect.objectContaining({ ev: "reviewed", keys: { "transcript:claude-code:c1": 2 } }),
    ])
    expect(await report(root)).toMatchObject({ sources: [], sourceMarks: {} })

    await appendFile(transcript, `${JSON.stringify({ type: "user" })}\n`)
    expect((await report(root)).sources).toEqual([expect.objectContaining({ fromLine: 2, lines: 3 })])
  })

  test("the session running the review is listed as running; --done marks it to its end, so the review is never mined", async () => {
    const root = await repo()
    const launched = (await realpath(root)).replace(/[^A-Za-z0-9]/g, "-")
    const transcript = path.join(TEST_HOME, ".claude", "projects", launched, "self.jsonl")
    await mkdir(path.dirname(transcript), { recursive: true })
    await writeFile(transcript, `${JSON.stringify({ type: "user" })}\n`)
    const inSession = { ...testEnv, CLAUDE_CODE_SESSION_ID: "self" }

    const document = JSON.parse((await runCli(root, ["review", "--format", "json"], "", inSession)).stdout)
    expect(document.sources).toEqual([expect.objectContaining({ session: "self", lines: 1, running: true })])

    // The review's own turns: subagents' reports quoting what they mined.
    await appendFile(transcript, `${JSON.stringify({ type: "user" })}\n`.repeat(3))
    expect((await runCli(root, ["review", "--done", await saved(document)], "", inSession)).code).toBe(0)
    expect(await reviewLog(root)).toEqual([
      expect.objectContaining({ ev: "reviewed", keys: { "transcript:claude-code:self": 4 } }),
    ])
    expect((await report(root)).sources).toEqual([])
  })

  test("memories and doc sections are sources: each once, marked by content, listed again when edited", async () => {
    const root = await repo([NO_TODO], {
      "README.md": "# App\n\n## Times\nStore times as UTC ISO strings.\n",
      "packages/app/README.md": "# App\n\n## Times\nStore times as UTC ISO strings.\n",
      "packages/app/.rulecast-config.yaml": localConfig([NO_TODO]),
    })
    const real = await realpath(root)
    // Listed from the nested project too, whose launch dirs include the root's.
    const memories = [real, path.join(real, "packages", "app")].map((dir) =>
      path.join(TEST_HOME, ".claude", "projects", dir.replace(/[^A-Za-z0-9]/g, "-"), "memory"),
    )
    for (const dir of memories) {
      await mkdir(dir, { recursive: true })
      await writeFile(path.join(dir, "feedback_pathlib.md"), "Use pathlib, never os.path.\n")
    }
    const document = await report(root)
    // The README mirror and the memory in two launch dirs are one unit each.
    expect(
      document.sources.map((source) => `${source.kind} ${source.path.startsWith("/") ? "memory" : source.path}`),
    ).toEqual(["memory memory", "doc README.md"])
    expect(document.sources[1]).toMatchObject({ heading: ["App", "Times"], line: 3 })
    expect(Object.values(document.sourceMarks)).toEqual([true, true])

    expect((await review(root, "--done", await saved(document))).code).toBe(0)
    expect(await reviewLog(root)).toEqual([expect.objectContaining({ ev: "reviewed", keys: document.sourceMarks })])
    expect(await report(root)).toMatchObject({ sources: [], sourceMarks: {} })

    await writeFile(path.join(root, "README.md"), "# App\n\n## Times\nStore times as UTC.\n")
    expect((await report(root)).sources).toEqual([expect.objectContaining({ kind: "doc", path: "README.md" })])
  })

  test("from a nested project, docs every config in the workspace owns are skipped, not only the audited ones", async () => {
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([{ ...NO_TODO, context: ["@README.md#logging"] }], {
        conventions: "docs/conventions.md",
      }),
      "docs/conventions.md": "# Conventions\n\n## Times\nStore times as UTC.\n",
      "README.md": "# App\n\n## Logging\nLog through app/log.py.\n",
      "a.py": "x = 1\n",
      "backend/.rulecast-config.yaml": localConfig([NO_TODO]),
    })
    expect((await report(root)).sources).toEqual([])
    expect((await report(path.join(root, "backend"))).sources).toEqual([])
  })

  test("--sources prints the projection of what the report listed: only up to its lines, never an edited unit", async () => {
    const root = await repo()
    const launched = (await realpath(root)).replace(/[^A-Za-z0-9]/g, "-")
    const transcript = path.join(TEST_HOME, ".claude", "projects", launched, "c1.jsonl")
    const memory = path.join(TEST_HOME, ".claude", "projects", launched, "memory", "feedback_clock.md")
    await mkdir(path.dirname(memory), { recursive: true })
    await writeFile(memory, "Take the time from app/clock.py.\n")
    const prompt = (content: string) =>
      `${JSON.stringify({ type: "user", timestamp: "2026-12-19T10:00:00.000Z", message: { content } })}\n`
    await writeFile(transcript, prompt("Never print; log through app/log.py."))
    const document = await report(root)
    const [listed, unit] = document.sources
    expect(listed).toMatchObject({ kind: "transcript", developerTurns: 1, lines: 1 })
    expect(unit).toMatchObject({ kind: "memory", harness: "claude-code", name: "feedback_clock.md" })
    expect(document.sourceBudget).toBeGreaterThan(0)
    const file = await saved(document)

    await appendFile(transcript, prompt("Arrived after the report."))
    await writeFile(memory, "Take the time from app/clock.py, always.\n")
    const printed = await review(root, "--sources", file)
    expect(printed.code).toBe(0)
    expect(printed.stdout).toBe(
      [
        `== ${listed!.id} session c1 lines 0-1 of ${transcript}`,
        "L0 developer (prompt, 2026-12-19T10:00:00.000Z): Never print; log through app/log.py.",
        "",
        `== ${unit!.id} changed since the report; left for the next review`,
        "",
      ].join("\n"),
    )
    expect((await review(root, "--sources", file, "--source", listed!.id)).stdout).not.toContain(unit!.id)
    expect(await review(root, "--sources", file, "--source", "content:nope")).toMatchObject({ code: 2 })
  })

  test("--sources and --source are usage errors outside their pairing", async () => {
    const root = await repo()
    const file = await saved(await report(root))
    expect(await review(root, "--sources", file, "--adopt", "x")).toMatchObject({ code: 2 })
    expect(await review(root, "--source", "x")).toMatchObject({ code: 2, stderr: expect.stringContaining("--sources") })
    expect(await review(root, "--sources", file, "--from", root)).toMatchObject({ code: 2 })
  })

  test("a promotion is blocked by one instance in the project, a baselined one included", async () => {
    const root = await repo()
    await log(root, session("p", Array<Outcome>(10).fill("fixed")))
    expect(kinds(await report(root))).toEqual(["promote no-todo warning→error"])
    expect((await report(root)).projects[0]!.proposals[0]!.evidence).toMatchObject({ existing: 0 })

    const [promote] = (await report(root)).projects[0]!.proposals

    await writeFile(path.join(root, "a.py"), "x = 1  # TODO\n")
    expect((await runCli(root, ["baseline"])).code).toBe(0)
    const blocked = (await report(root)).projects[0]!
    expect(blocked.proposals).toEqual([])
    // Shown, with the id it would have unblocked and what blocks it (D49).
    expect(blocked.blocked).toEqual([
      {
        ...promote,
        why: expect.any(String),
        evidence: { ...promote!.evidence, existing: 1 },
        blockedBy: "1 existing instance",
      },
    ])
    expect((await review(root)).stdout).toContain(
      `nothing to propose\n\nblocked\n  no-todo warning → error  [${promote!.id}]\n    1 existing instance\n`,
    )
    expect(await review(root, "--adopt", promote!.id)).toMatchObject({
      code: 2,
      stderr: expect.stringContaining(`${promote!.id} is blocked: 1 existing instance`),
    })
    expect(await reviewLog(root)).toEqual([])

    // Declining it is the developer's call even while blocked, and it stays gone (D51).
    expect((await review(root, "--decline", promote!.id)).code).toBe(0)
    expect((await reviewLog(root)).map((event) => [event.ev, event.proposal])).toEqual([["declined", promote!.id]])
    expect((await report(root)).projects[0]).toMatchObject({ proposals: [], blocked: [] })
  })

  test("the review log is untracked, not ignored, so the developer commits it", async () => {
    const root = await repo()
    const correction = {
      s: "x",
      turnAt: new Date().toISOString(),
      sentence: "s",
      outcome: "declined",
      rule: null,
      layer: null,
    }
    expect((await review(root, "--record-correction", JSON.stringify(correction))).code).toBe(0)
    const status = await git(root, "status", "--porcelain", "--untracked-files=all")
    expect(status.split("\n")).toEqual(
      expect.arrayContaining(["?? .rulecast/review.jsonl", "?? .rulecast/.gitattributes"]),
    )
  })

  test("two branches that each reviewed merge their review logs without a conflict", async () => {
    const root = await repo()
    const correction = (s: string) =>
      JSON.stringify({ s, turnAt: new Date().toISOString(), sentence: s, outcome: "declined", rule: null, layer: null })
    const commit = async () => {
      await git(root, "add", "-A")
      await git(root, "commit", "-q", "-m", "review")
    }
    await git(root, "checkout", "-q", "-b", "other")
    await review(root, "--record-correction", correction("other"))
    await commit()
    await git(root, "checkout", "-q", "main")
    await review(root, "--record-correction", correction("main"))
    await commit()
    await git(root, "merge", "-q", "--no-edit", "other")
    expect((await reviewLog(root)).map((event) => event.s).sort()).toEqual(["main", "other"])
    expect((await report(root)).projects[0]!.evidence.corrections).toBe(2)
  })

  test("records of a rule renamed or removed since propose nothing", async () => {
    const root = await repo()
    await log(
      root,
      noisy().map((record) => ({ ...record, found: record.found.map((finding) => ({ ...finding, r: "old-name" })) })),
    )
    expect((await report(root)).projects[0]!.proposals).toEqual([])
  })

  test("flags that cannot go together are usage errors", async () => {
    const root = await repo()
    for (const args of [
      ["--adopt", "a", "--decline", "b"],
      ["--project", "."],
      ["--done", "r.json", "--from", "."],
      ["--done", "missing.json"],
      ["--format", "sarif"],
    ]) {
      expect((await review(root, ...args)).code).toBe(2)
    }
  })
})
