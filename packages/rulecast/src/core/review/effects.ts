import {
  agentTurns,
  effectiveFalsePositiveShare,
  effectiveFalsePositives,
  type FindingLife,
  isRun,
  roundRate,
} from "../stats/derive"
import type { FindingsRecord } from "../stats/log"
import type { AdoptedEvent, Correction } from "./log"
import type { Metric } from "./types"

/**
 * Whether an adopted proposal had the effect it was expected to have: PDCA's Check on the last
 * review's Act. Each metric is a rate (per finding fired, or per agent turn), so a window before the
 * adoption and the one after it compare however long each ran.
 */

/** Agent turns after an adoption before its effect is judged: fewer is noise, not an effect. */
export const HELD_MIN_TURNS = 20
/** The evidence an adoption's `before` is measured over. */
export const BEFORE_DAYS = 30

const DAY_MS = 24 * 60 * 60 * 1000

/** Everything a metric is measured from: the whole replay, so windows cut lives, not records. */
export interface MetricEvidence {
  records: readonly FindingsRecord[]
  /** `derive` over `records`. */
  lives: readonly FindingLife[]
  corrections: readonly Correction[]
}

/** `[from, to)`, ISO times; null is open. */
interface Window {
  from: string | null
  to: string | null
}

const within = (at: string, { from, to }: Window) => (from === null || at >= from) && (to === null || at < to)

/**
 * The corrections made in the agent sessions `records` hold: a per-turn rate's numerator drawn from
 * the same sample as its denominator (a ratio estimator), so the whole team's committed corrections
 * are not divided by one machine's turns, and a run is no agent session.
 */
export function correctionsIn(records: readonly FindingsRecord[], corrections: readonly Correction[]): Correction[] {
  const sessions = new Set(records.filter((record) => !isRun(record)).map((record) => record.s))
  return corrections.filter((correction) => sessions.has(correction.s))
}

/**
 * The metric for `rule` over the window: the share of the agents' findings nobody acted on (0 with
 * none fired, so a rule switched off has none), or per agent turn (null with no turn) its findings
 * fired, the stops it blocked, or the corrections made in the window's agent sessions
 * (`correctionsIn`). Corrections count by the turn they corrected, those naming the rule as one it
 * already covers.
 */
export function measure(evidence: MetricEvidence, metric: Metric, rule: string | null, window: Window): number | null {
  const ruleMatches = (id: string | null) => rule === null || id === rule
  const lives = evidence.lives.filter((life) => ruleMatches(life.rule) && within(life.firstAt, window))
  if (metric === "effectiveFalsePositiveRate") {
    let count = 0
    let fired = 0
    for (const efp of effectiveFalsePositives(lives).values()) {
      count += efp.count
      fired += efp.fired
    }
    return effectiveFalsePositiveShare({ count, fired })
  }
  const records = evidence.records.filter((record) => within(record.at, window))
  const turns = agentTurns(records)
  if (turns === 0) return null
  if (metric === "firedPerTurn") return lives.filter((life) => !isRun(life)).length / turns
  if (metric === "blockedPerTurn") {
    const blocked = records.filter(
      (record) => !isRun(record) && record.found.some((finding) => finding.o === "blocked" && ruleMatches(finding.r)),
    )
    return blocked.length / turns
  }
  const corrections = correctionsIn(records, evidence.corrections).filter(
    (correction) =>
      correction.outcome === "existing" && ruleMatches(correction.rule) && within(correction.turnAt, window),
  )
  return corrections.length / turns
}

/** The metric over the BEFORE_DAYS of evidence before `at`: what an adoption records as `before`. */
export function before(evidence: MetricEvidence, metric: Metric, rule: string | null, at: Date): number | null {
  const from = new Date(at.getTime() - BEFORE_DAYS * DAY_MS).toISOString()
  return measure(evidence, metric, rule, { from, to: at.toISOString() })
}

/** An adopted proposal, and whether it held. */
export interface Effect {
  proposal: string
  kind: AdoptedEvent["kind"]
  rule: string | null
  subject: string | null
  at: string
  metric: Metric | null
  expected: "down" | "up" | null
  before: number | null
  /** The metric over the evidence since the adoption; null until it is judged. */
  now: number | null
  /** Agent turns since the adoption. */
  turns: number
  /**
   * `true`: the metric moved the expected way, or stayed at 0 when expected down from 0 (at the
   * floor), or a repair's proposal is gone; `false`: it did not, equal included; `null`: not yet, with fewer than HELD_MIN_TURNS agent turns since, or nothing to
   * compare with.
   */
  held: boolean | null
}

/**
 * `proposed`: whether the evidence still raises the adopted proposal, declined or not: a repair held
 * once it does not (D50).
 */
export function effect(adopted: AdoptedEvent, evidence: MetricEvidence, proposed: boolean): Effect {
  const since = { from: adopted.at, to: null }
  const turns = agentTurns(evidence.records.filter((record) => within(record.at, since)))
  const base = {
    proposal: adopted.proposal,
    kind: adopted.kind,
    rule: adopted.rule,
    subject: adopted.subject,
    at: adopted.at,
    metric: adopted.metric,
    expected: adopted.expected,
    // Rounded for the report only; the log keeps the exact ratio, which `held` compares (D48).
    before: adopted.before === null ? null : roundRate(adopted.before),
    turns,
  }
  if (adopted.kind === "repair") return { ...base, now: null, held: proposed ? null : true }
  if (adopted.metric === null || adopted.expected === null || adopted.before === null || turns < HELD_MIN_TURNS) {
    return { ...base, now: null, held: null }
  }
  const now = measure(evidence, adopted.metric, adopted.rule, since)
  if (now === null) return { ...base, now, held: null }
  // Down from 0 cannot go lower: staying at the floor is what the change was for (PDCA's Check needs
  // a metric that can both pass and fail).
  const held =
    adopted.expected === "down" ? now < adopted.before || (adopted.before === 0 && now === 0) : now > adopted.before
  return { ...base, now: roundRate(now), held }
}
