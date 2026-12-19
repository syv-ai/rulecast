import { writeFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"

import { LAYERS, type Layer } from "../compile/layer"
import { AGENT_DIR, agentDir, WRITTEN_BY } from "../delivery/persist"
import { appendRecords } from "../jsonl"
import { readLines } from "../stats/log"
import { type Evidence, recordId, type SourcedRecord } from "../stats/sources"
import type { SourceRef } from "./sources"
import { METRICS, type Metric, PROPOSAL_KINDS, type ProposalKind } from "./types"

/**
 * The review log, `.rulecast/review.jsonl` in each project: what the developer's reviews have seen,
 * adopted, declined and the corrections they confirmed. It is committed, and append-only (event
 * sourcing): the state is a fold of the events, and the fold is order-free (cursors keep their
 * maximum, the rest are sets by content), so a union merge of two branches' files is a valid log
 * (a G-Set).
 */
export const REVIEW_LOG = "review.jsonl"

export const REVIEW_LOG_VERSION = 1

/**
 * Written next to the log on its first append: git's built-in union driver keeps both sides' lines,
 * so two branches' reviews merge without a conflict.
 */
export const REVIEW_LOG_ATTRIBUTES = `${WRITTEN_BY}: two branches' review events merge by keeping both.\n${REVIEW_LOG} merge=union\n`

/**
 * How far a partition has been reviewed (a watermark, with the offset its data allows, as Kafka keeps
 * one per partition):
 * - `true`: a `segment:<id>` (one CI or cloud run, never changed once written) or a
 *   `correction:<recordId>`, reviewed whole;
 * - a number: a `transcript:<harness>:<session>`, the lines reviewed;
 * - `true` for a `content:<hash>` too: a memory or doc unit, reviewed as it read then;
 * - `{ at, ids }`: a `session:<p>:<s>` appended in order on one machine, the time of the last record
 *   reviewed and the ids of the records of exactly that time.
 */
export type Cursor = true | number | { at: string; ids: string[] }

export interface ReviewedEvent {
  v: typeof REVIEW_LOG_VERSION
  ev: "reviewed"
  at: string
  /** Partition key → cursor. */
  keys: Record<string, Cursor>
}

export interface AdoptedEvent {
  v: typeof REVIEW_LOG_VERSION
  ev: "adopted"
  at: string
  /** The proposal's id (proposals.ts). */
  proposal: string
  kind: ProposalKind
  rule: string | null
  subject: string | null
  /** The metric it should move, its value when adopted, and which way; null for a repair. */
  metric: Metric | null
  before: number | null
  expected: "down" | "up" | null
}

export interface DeclinedEvent {
  v: typeof REVIEW_LOG_VERSION
  ev: "declined"
  at: string
  proposal: string
}

/**
 * A correction the developer confirmed in a review: what it made. A new rule names its id and layer;
 * one an existing rule already covers names that rule; a declined one makes nothing.
 */
export type CorrectionOutcome =
  | { outcome: "rule"; rule: string; layer: Layer }
  | { outcome: "existing"; rule: string; layer: Layer | null }
  | { outcome: "declined"; rule: null; layer: null }

export type Correction = {
  v: typeof REVIEW_LOG_VERSION
  ev: "correction"
  /** When it was recorded. */
  at: string
  /** When the corrected turn happened: what time windows use. */
  turnAt: string
  /** The project (FindingsRecord.p) and the session the correction was made in. */
  p: string
  s: string
  sentence: string
} & CorrectionOutcome

export type ReviewEvent = ReviewedEvent | AdoptedEvent | DeclinedEvent | Correction

export interface ReviewState {
  reviewed: Map<string, Cursor>
  /** In time order. */
  adopted: AdoptedEvent[]
  declined: Set<string>
  /** In time order. */
  corrections: Correction[]
}

export const cursorSchema = z.union([
  z.literal(true),
  z.number().int().nonnegative(),
  z.object({ at: z.string(), ids: z.array(z.string()) }),
])

const event = { v: z.literal(REVIEW_LOG_VERSION), at: z.string() }

/** What a correction says, and the shapes its outcome may take: shared by the reader and `--record-correction`. */
const correctionFields = { turnAt: z.string(), s: z.string(), sentence: z.string() }
const ruleOutcome = { outcome: z.literal("rule"), rule: z.string(), layer: z.enum(LAYERS) }
const existingOutcome = { outcome: z.literal("existing"), rule: z.string(), layer: z.enum(LAYERS).nullable() }
const declinedOutcome = { outcome: z.literal("declined"), rule: z.null(), layer: z.null() }

const correctionEvent = <T extends z.ZodRawShape>(outcome: T) =>
  z.object({ ...event, ev: z.literal("correction"), p: z.string(), ...correctionFields, ...outcome })

/** What the reader accepts; a correction only in a shape its outcome allows. */
const reviewEventSchema = z.union([
  z.object({ ...event, ev: z.literal("reviewed"), keys: z.record(z.string(), cursorSchema) }),
  z.object({
    ...event,
    ev: z.literal("adopted"),
    proposal: z.string(),
    kind: z.enum(PROPOSAL_KINDS),
    rule: z.string().nullable(),
    subject: z.string().nullable(),
    metric: z.enum(METRICS).nullable(),
    before: z.number().nullable(),
    expected: z.enum(["down", "up"]).nullable(),
  }),
  z.object({ ...event, ev: z.literal("declined"), proposal: z.string() }),
  correctionEvent(ruleOutcome),
  correctionEvent(existingOutcome),
  correctionEvent(declinedOutcome),
]) satisfies z.ZodType<ReviewEvent>

const correctionInput = <T extends z.ZodRawShape>(outcome: T) =>
  z.strictObject({ ...correctionFields, turnAt: z.iso.datetime(), ...outcome })

/**
 * A correction as the skill records it (`rulecast review --record-correction`): without the `v`,
 * `at`, `ev` and `p` the command adds, nothing else, and `turnAt` an ISO time in UTC, as the time
 * windows compare it.
 */
export const correctionInputSchema = z.discriminatedUnion("outcome", [
  correctionInput(ruleOutcome),
  correctionInput(existingOutcome),
  correctionInput(declinedOutcome),
])

/** A cursor's maximum. A key's cursors are all of its partition's kind; a mix only a hand edit makes keeps the later. */
function furthest(a: Cursor, b: Cursor): Cursor {
  if (typeof a === "number" && typeof b === "number") return Math.max(a, b)
  if (typeof a === "object" && typeof b === "object") {
    if (a.at !== b.at) return a.at > b.at ? a : b
    return { at: a.at, ids: [...new Set([...a.ids, ...b.ids])].sort() }
  }
  return b
}

/**
 * The fold. Events are taken once each by content and in time order (ties by id), so the state does
 * not hang on the order lines sit in the file, which a union merge does not fix.
 */
function fold(events: readonly ReviewEvent[]): ReviewState {
  const state: ReviewState = { reviewed: new Map(), adopted: [], declined: new Set(), corrections: [] }
  const byId = new Map(events.map((item) => [recordId(item), item]))
  const ordered = [...byId].sort(([idA, a], [idB, b]) =>
    a.at !== b.at ? (a.at < b.at ? -1 : 1) : idA < idB ? -1 : idA > idB ? 1 : 0,
  )
  for (const [, item] of ordered) {
    if (item.ev === "reviewed") {
      for (const [key, cursor] of Object.entries(item.keys)) {
        const known = state.reviewed.get(key)
        state.reviewed.set(key, known === undefined ? cursor : furthest(known, cursor))
      }
    } else if (item.ev === "adopted") state.adopted.push(item)
    else if (item.ev === "declined") state.declined.add(item.proposal)
    else state.corrections.push(item)
  }
  return state
}

/** The project's review state; a line that is not an event of this version is skipped and counted. */
export async function readReviewLog(root: string): Promise<{ state: ReviewState; skipped: number }> {
  const read = await readLines(path.join(root, AGENT_DIR, REVIEW_LOG), reviewEventSchema)
  return { state: fold(read?.values ?? []), skipped: read?.skipped ?? 0 }
}

/** Appends to the project's log, and on its first write the attributes that union-merge it. */
export async function appendReviewEvents(root: string, events: readonly ReviewEvent[]): Promise<void> {
  if (events.length === 0) return
  const dir = agentDir(root)
  try {
    await writeFile(path.join(dir, ".gitattributes"), REVIEW_LOG_ATTRIBUTES, { flag: "wx" })
  } catch (error) {
    // One the project already has, edited or not, is left alone.
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  }
  await appendRecords(path.join(dir, REVIEW_LOG), events)
}

/** What a review has not seen yet, and the cursors that would mark it reviewed. */
export interface Unreviewed {
  /** In evidence order. */
  records: SourcedRecord[]
  corrections: Correction[]
  /** Each source with something unseen: a transcript from its cursor on, a unit whose content is new. */
  sources: SourceRef[]
  /** Marks the records and corrections: for the project's own log. */
  marks: Record<string, Cursor>
  /** Marks the sources: workspace-wide, for the topmost config's log. */
  sourceMarks: Record<string, Cursor>
}

const isSessionCursor = (cursor: Cursor | undefined): cursor is { at: string; ids: string[] } =>
  typeof cursor === "object"

function seen(state: ReviewState, { record, partition }: SourcedRecord): boolean {
  const cursor = state.reviewed.get(partition)
  if (cursor === true) return true
  if (!isSessionCursor(cursor)) return false
  return record.at < cursor.at || (record.at === cursor.at && cursor.ids.includes(recordId(record)))
}

/**
 * Per partition kind: a segment never marked is unreviewed whole, however old, so a late one is never
 * dropped; a session's records only past its cursor; a correction until its key is marked, whenever it
 * was merged in; a transcript past the lines reviewed; a memory or doc unit until its content key is
 * marked. A session's mark is its last record's time and every record of that time.
 */
export function unreviewed(state: ReviewState, evidence: Evidence, sources: readonly SourceRef[]): Unreviewed {
  const records = evidence.records.filter((item) => !seen(state, item))
  const marks: Record<string, Cursor> = {}
  const last = new Map<string, string>()
  for (const { record, partition } of records) {
    if (partition.startsWith("segment:")) marks[partition] = true
    else if ((last.get(partition) ?? "") < record.at) last.set(partition, record.at)
  }
  for (const [partition, at] of last) {
    const ids = evidence.records
      .filter((item) => item.partition === partition && item.record.at === at)
      .map((item) => recordId(item.record))
    marks[partition] = { at, ids }
  }

  const corrections = state.corrections.filter((item) => !state.reviewed.has(`correction:${recordId(item)}`))
  for (const item of corrections) marks[`correction:${recordId(item)}`] = true

  const listed: SourceRef[] = []
  const sourceMarks: Record<string, Cursor> = {}
  for (const source of sources) {
    const cursor = state.reviewed.get(source.id)
    if (source.kind === "transcript") {
      const fromLine = typeof cursor === "number" ? cursor : 0
      if (source.lines <= fromLine) continue
      listed.push({ ...source, fromLine })
      sourceMarks[source.id] = source.lines
    } else if (cursor !== true) {
      listed.push(source)
      sourceMarks[source.id] = true
    }
  }
  return { records, corrections, sources: listed, marks, sourceMarks }
}
