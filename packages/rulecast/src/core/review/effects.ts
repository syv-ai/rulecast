import {
  agentTurns,
  effectiveFalsePositiveShare,
  effectiveFalsePositives,
  type FindingLife,
  isRun,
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
 * The metric for `rule` over the window: the share of the agents' findings nobody acted on (0 with
 * none fired, so a rule switched off has none), or findings fired or corrections made per agent turn
 * (null with no turn). Corrections count by the turn they corrected, those naming the rule as one it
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
  const turns = agentTurns(evidence.records.filter((record) => within(record.at, window)))
  if (turns === 0) return null
  if (metric === "firedPerTurn") return lives.filter((life) => !isRun(life)).length / turns
  const corrections = evidence.corrections.filter(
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
   * `true`: the metric moved the expected way (a repair: its proposal is gone); `false`: it did not,
   * equal included; `null`: not yet, with fewer than HELD_MIN_TURNS agent turns since, or nothing to
   * compare with.
   */
  held: boolean | null
}

/** `proposed`: whether the adopted proposal is among the current ones: a repair held once it is not. */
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
    before: adopted.before,
    turns,
  }
  if (adopted.kind === "repair") return { ...base, now: null, held: proposed ? null : true }
  if (adopted.metric === null || adopted.expected === null || adopted.before === null || turns < HELD_MIN_TURNS) {
    return { ...base, now: null, held: null }
  }
  const now = measure(evidence, adopted.metric, adopted.rule, since)
  if (now === null) return { ...base, now, held: null }
  return { ...base, now, held: adopted.expected === "down" ? now < adopted.before : now > adopted.before }
}
