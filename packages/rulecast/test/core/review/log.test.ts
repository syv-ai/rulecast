import { existsSync } from "node:fs"
import { appendFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, test } from "vitest"

import { AGENT_DIR } from "../../../src/core/delivery/persist"
import {
  appendReviewEvents,
  type Correction,
  REVIEW_LOG,
  REVIEW_LOG_ATTRIBUTES,
  type ReviewEvent,
  readReviewLog,
  unreviewed,
} from "../../../src/core/review/log"
import { contentId, type TranscriptSource, type UnitSource } from "../../../src/core/review/sources"
import type { FindingsRecord } from "../../../src/core/stats/log"
import { type Evidence, recordId, type SourcedRecord } from "../../../src/core/stats/sources"
import { createRepo, git } from "../../helpers/git"

const T = (minute: number) => new Date(Date.UTC(2026, 11, 19, 10, minute)).toISOString()

const record = (at: string, s: string, extra: Partial<FindingsRecord> = {}): FindingsRecord => ({
  v: 1,
  at,
  s,
  a: "main",
  ev: "edit",
  p: ".",
  files: [],
  ran: {},
  found: [],
  ign: [],
  ...extra,
})

const inSession = (item: FindingsRecord): SourcedRecord => ({ record: item, partition: `session:.:${item.s}` })
const inSegment = (item: FindingsRecord, segment: string): SourcedRecord => ({
  record: item,
  partition: `segment:${segment}`,
})
const evidence = (records: SourcedRecord[]): Evidence => ({ records, sources: [] })

/** Loose on purpose: the reader is tested with corrections their type would refuse. */
const correction = (at: string, extra: Record<string, unknown> = {}): Correction =>
  ({
    v: 1,
    ev: "correction",
    at,
    turnAt: at,
    p: ".",
    s: "s1",
    sentence: "Services raise domain exceptions, never HTTP ones.",
    outcome: "rule",
    rule: "no-http-in-services",
    layer: "detector",
    ...extra,
  }) as Correction

const reviewed = (at: string, keys: Record<string, true | number | { at: string; ids: string[] }>): ReviewEvent => ({
  v: 1,
  ev: "reviewed",
  at,
  keys,
})

const tempRoot = () => mkdtemp(path.join(tmpdir(), "rulecast-review-log-"))
const logFile = (root: string) => path.join(root, AGENT_DIR, REVIEW_LOG)
const jsonl = (events: readonly unknown[]) => events.map((event) => `${JSON.stringify(event)}\n`).join("")

async function rootWith(lines: string): Promise<string> {
  const root = await tempRoot()
  await mkdir(path.join(root, AGENT_DIR))
  await writeFile(logFile(root), lines)
  return root
}

describe("readReviewLog", () => {
  test("no log, or an empty one, is the empty state", async () => {
    const empty = { reviewed: new Map(), adopted: [], declined: new Set(), corrections: [] }
    expect(await readReviewLog(await tempRoot())).toEqual({ state: empty, skipped: 0 })
    expect(await readReviewLog(await rootWith(""))).toEqual({ state: empty, skipped: 0 })
  })

  test("a line that is not an event is skipped and counted", async () => {
    const root = await rootWith(
      `not json\n${jsonl([
        { v: 1, ev: "nope", at: T(0) },
        { v: 2, ev: "declined" },
      ])}`,
    )
    await appendFile(logFile(root), jsonl([{ v: 1, ev: "declined", at: T(1), proposal: "abc" }]))
    const { state, skipped } = await readReviewLog(root)
    expect(skipped).toBe(3)
    expect([...state.declined]).toEqual(["abc"])
  })

  test("a correction is read only in a valid shape", async () => {
    const valid = [
      correction(T(1)),
      correction(T(2), { outcome: "existing", rule: "r", layer: null }),
      correction(T(3), { outcome: "declined", rule: null, layer: null }),
    ]
    const invalid = [
      correction(T(4), { layer: null }), // a new rule needs its layer
      correction(T(5), { rule: null }), // and its id
      correction(T(6), { outcome: "existing", rule: null, layer: null }), // the rule it already is
      correction(T(7), { outcome: "declined", rule: "r", layer: null }), // nothing was made
      correction(T(8), { outcome: "declined", rule: null, layer: "detector" }),
    ]
    const { state, skipped } = await readReviewLog(await rootWith(jsonl([...valid, ...invalid])))
    expect(state.corrections).toEqual(valid)
    expect(skipped).toBe(invalid.length)
  })

  test("a reviewed cursor keeps its maximum, whatever the order its events are in", async () => {
    const events = [
      reviewed(T(1), { "transcript:pi:a": 40, "session:.:s1": { at: T(5), ids: ["x"] }, "segment:1": true }),
      reviewed(T(2), { "transcript:pi:a": 12, "session:.:s1": { at: T(5), ids: ["y"] } }),
      reviewed(T(3), { "session:.:s2": { at: T(9), ids: ["z"] } }),
      reviewed(T(4), { "session:.:s2": { at: T(8), ids: ["w"] } }),
    ]
    for (const order of [events, [...events].reverse()]) {
      const { state } = await readReviewLog(await rootWith(jsonl(order)))
      expect(Object.fromEntries(state.reviewed)).toEqual({
        "transcript:pi:a": 40,
        "session:.:s1": { at: T(5), ids: ["x", "y"] },
        "session:.:s2": { at: T(9), ids: ["z"] },
        "segment:1": true,
      })
    }
  })

  test("adopted, declined and corrections are sets by content", async () => {
    const adopted: ReviewEvent = {
      v: 1,
      ev: "adopted",
      at: T(1),
      proposal: "p1",
      kind: "demote",
      rule: "r",
      subject: null,
      metric: "effectiveFalsePositiveRate",
      before: 0.3,
      expected: "down",
    }
    const declined: ReviewEvent = { v: 1, ev: "declined", at: T(2), proposal: "p2" }
    const { state } = await readReviewLog(
      await rootWith(jsonl([adopted, declined, correction(T(3)), adopted, declined, correction(T(3))])),
    )
    expect(state.adopted).toEqual([adopted])
    expect([...state.declined]).toEqual(["p2"])
    expect(state.corrections).toEqual([correction(T(3))])
  })

  test("a union merge of two branches' logs folds to the state of either order", async () => {
    const base = [reviewed(T(0), { "segment:0": true })]
    const ours = [correction(T(2)), reviewed(T(4), { "transcript:claude-code:a": 10 })]
    const theirs = [
      { v: 1, ev: "declined", at: T(3), proposal: "p" } as ReviewEvent,
      correction(T(1), { s: "s2" }),
      reviewed(T(5), { "transcript:claude-code:a": 7, "segment:9": true }),
    ]
    const fold = async (events: readonly unknown[]) => (await readReviewLog(await rootWith(jsonl(events)))).state
    const interleaved = await fold([...base, ours[0], theirs[0], theirs[1], ours[1], theirs[2]])
    expect(await fold([...base, ...ours, ...theirs])).toEqual(interleaved)
    expect(await fold([...base, ...theirs, ...ours])).toEqual(interleaved)
    expect(interleaved.corrections.map((item) => item.at)).toEqual([T(1), T(2)])
  })
})

describe("appendReviewEvents", () => {
  test("appends to the log, which reads back as written", async () => {
    const root = await tempRoot()
    await appendReviewEvents(root, [correction(T(1))])
    await appendReviewEvents(root, [reviewed(T(2), { "segment:a": true })])
    const { state, skipped } = await readReviewLog(root)
    expect(skipped).toBe(0)
    expect(state.corrections).toEqual([correction(T(1))])
    expect(state.reviewed.get("segment:a")).toBe(true)
  })

  test("the first write sets the union merge for the log; an attributes file the project edited is left alone", async () => {
    const root = await tempRoot()
    await appendReviewEvents(root, [correction(T(1))])
    const attributes = path.join(root, AGENT_DIR, ".gitattributes")
    expect(await readFile(attributes, "utf8")).toBe(REVIEW_LOG_ATTRIBUTES)
    expect(REVIEW_LOG_ATTRIBUTES).toContain("review.jsonl merge=union\n")

    const edited = await tempRoot()
    await mkdir(path.join(edited, AGENT_DIR))
    await writeFile(path.join(edited, AGENT_DIR, ".gitattributes"), "*.json text\n")
    await appendReviewEvents(edited, [correction(T(1))])
    expect(await readFile(path.join(edited, AGENT_DIR, ".gitattributes"), "utf8")).toBe("*.json text\n")
  })

  test("nothing to append writes nothing", async () => {
    const root = await tempRoot()
    await appendReviewEvents(root, [])
    expect(existsSync(path.join(root, AGENT_DIR))).toBe(false)
  })

  test("after a first review git shows the log and its attributes as untracked, not ignored", async () => {
    const root = await createRepo({ "README.md": "x\n" })
    await appendReviewEvents(root, [reviewed(T(1), { "segment:a": true })])
    const status = await git(root, "status", "--porcelain", "--untracked-files=all")
    expect(status.split("\n").sort()).toEqual(["?? .rulecast/.gitattributes", "?? .rulecast/review.jsonl"])
  })

  test("two branches that each record a correction merge without a conflict, keeping both", async () => {
    const root = await createRepo({ "README.md": "x\n" })
    await appendReviewEvents(root, [reviewed(T(0), { "segment:a": true })])
    await git(root, "add", ".rulecast")
    await git(root, "commit", "-q", "-m", "review")
    await git(root, "checkout", "-q", "-b", "other")
    await appendReviewEvents(root, [correction(T(2), { s: "other" })])
    await git(root, "commit", "-q", "-am", "other review")
    await git(root, "checkout", "-q", "main")
    await appendReviewEvents(root, [correction(T(1), { s: "main" })])
    await git(root, "commit", "-q", "-am", "main review")

    await git(root, "merge", "-q", "--no-edit", "other")
    const { state, skipped } = await readReviewLog(root)
    expect(skipped).toBe(0)
    expect(state.corrections.map((item) => item.s)).toEqual(["main", "other"])
  })
})

describe("unreviewed", () => {
  const read = async (events: ReviewEvent[]) => (await readReviewLog(await rootWith(jsonl(events)))).state

  test("a segment never marked is wholly unreviewed, however old; a marked one is not", async () => {
    const old = record(T(0), "run:feat", { a: "cli", ev: "run" })
    const late = record(T(1), "run:feat", { a: "cli", ev: "run", files: ["a.ts"] })
    const state = await read([reviewed(T(30), { "segment:done": true })])
    const result = unreviewed(state, evidence([inSegment(old, "done"), inSegment(late, "late")]), [])
    expect(result.records).toEqual([inSegment(late, "late")])
    expect(result.marks).toEqual({ "segment:late": true })
  })

  test("a session's records are unreviewed only past its cursor", async () => {
    const before = record(T(1), "s1")
    const sameTimeSeen = record(T(2), "s1", { files: ["seen.ts"] })
    const sameTimeNew = record(T(2), "s1", { files: ["new.ts"] })
    const after = record(T(3), "s1")
    const state = await read([reviewed(T(10), { "session:.:s1": { at: T(2), ids: [recordId(sameTimeSeen)] } })])
    const records = [before, sameTimeSeen, sameTimeNew, after].map(inSession)
    const result = unreviewed(state, evidence(records), [])
    expect(result.records).toEqual([inSession(sameTimeNew), inSession(after)])
    expect(result.marks).toEqual({ "session:.:s1": { at: T(3), ids: [recordId(after)] } })
  })

  test("the mark at a session's last time names every record of that time", async () => {
    const one = record(T(2), "s2", { files: ["one.ts"] })
    const two = record(T(2), "s2", { files: ["two.ts"] })
    const result = unreviewed(await read([]), evidence([inSession(one), inSession(two)]), [])
    expect(result.marks).toEqual({ "session:.:s2": { at: T(2), ids: [recordId(one), recordId(two)] } })
  })

  test("a correction is unreviewed until its key is marked, even one merged in with an older time", async () => {
    const seen = correction(T(1))
    const merged = correction(T(0), { s: "other-branch" })
    const state = await read([seen, reviewed(T(5), { [`correction:${recordId(seen)}`]: true }), merged])
    const result = unreviewed(state, evidence([]), [])
    expect(result.corrections).toEqual([merged])
    expect(result.marks).toEqual({ [`correction:${recordId(merged)}`]: true })
  })

  test("a transcript is unreviewed past the lines its cursor counts, and marked up to its length", async () => {
    const ref = (session: string, lines: number, fromLine = 0): TranscriptSource => ({
      kind: "transcript",
      id: `transcript:codex:${session}`,
      harness: "codex",
      session,
      path: `/t/${session}.jsonl`,
      fromLine,
      lines,
    })
    const state = await read([reviewed(T(1), { "transcript:codex:resumed": 10, "transcript:codex:done": 4 })])
    const result = unreviewed(state, evidence([]), [ref("resumed", 25), ref("done", 4), ref("new", 3)])
    expect(result.sources).toEqual([ref("resumed", 25, 10), ref("new", 3)])
    expect(result.sourceMarks).toEqual({ "transcript:codex:resumed": 25, "transcript:codex:new": 3 })
    expect(result.marks).toEqual({})
  })

  test("a memory or doc unit is unreviewed until its content key is marked; an edit is a new unit", async () => {
    const unit = (text: string): UnitSource => ({
      kind: "doc",
      id: contentId(text),
      path: "README.md",
      heading: ["Times"],
      line: 3,
      text,
    })
    const before = unit("## Times\nStore times as UTC.")
    const edited = unit("## Times\nStore times as UTC ISO strings.")
    const state = await read([reviewed(T(1), { [before.id]: true })])
    const result = unreviewed(state, evidence([]), [before, edited])
    expect(result.sources).toEqual([edited])
    expect(result.sourceMarks).toEqual({ [edited.id]: true })
  })
})
