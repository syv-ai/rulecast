import { describe, expect, test } from "vitest"

import { effect, HELD_MIN_TURNS, type MetricEvidence, measure } from "../../../src/core/review/effects"
import type { AdoptedEvent, Correction } from "../../../src/core/review/log"
import { derive } from "../../../src/core/stats/derive"
import { type FindingsRecord, RUN_AGENT } from "../../../src/core/stats/log"

/** Record times a second apart from 10:00, so a window can cut between any two. */
const at = (second: number) => new Date(Date.UTC(2026, 11, 1, 10, 0, second)).toISOString()

const stop = (second: number, s: string, found: FindingsRecord["found"] = []): FindingsRecord => ({
  v: 1,
  at: at(second),
  s,
  a: "main",
  ev: "stop",
  files: ["a.py"],
  ran: { r: [0] },
  found,
  ign: [],
})

const run = (second: number): FindingsRecord => ({ ...stop(second, "run:feat"), a: RUN_AGENT, ev: "run" })

const correction = (s: string, second: number): Correction => ({
  v: 1,
  ev: "correction",
  at: at(100),
  turnAt: at(second),
  p: ".",
  s,
  sentence: "x",
  outcome: "existing",
  rule: "r",
  layer: null,
})

const evidence = (records: FindingsRecord[], corrections: Correction[] = []): MetricEvidence => ({
  records,
  lives: derive(records),
  corrections,
})

const ALL = { from: null, to: null }

describe("measure", () => {
  test("corrections per turn counts only corrections from the evidence's agent sessions (D36)", () => {
    const records = [stop(1, "s1"), stop(2, "s2"), run(3), stop(4, "s2"), stop(5, "s3")]
    const corrections = [
      correction("s1", 1),
      // Another machine's session, and a run's: neither is in this sample of turns.
      correction("elsewhere", 2),
      correction("run:feat", 3),
    ]
    expect(measure(evidence(records, corrections), "correctionsPerTurn", "r", ALL)).toBe(1 / 4)
    // A window holds the sessions of its own records only.
    expect(measure(evidence(records, corrections), "correctionsPerTurn", "r", { from: at(2), to: null })).toBe(0)
  })

  test("blocked per turn counts the rule's blocked stops over the agents' turns", () => {
    const blocked = (id: string, r = "r") => ({ r, id, f: "a.py", l: 1, o: "blocked" as const })
    const records = [
      stop(1, "s1", [blocked("a"), blocked("b")]),
      stop(2, "s1", [blocked("c", "other")]),
      stop(3, "s1"),
      stop(4, "s2"),
      { ...run(5), found: [blocked("d")] },
    ]
    expect(measure(evidence(records), "blockedPerTurn", "r", ALL)).toBe(1 / 4)
  })
})

describe("effect", () => {
  const turns = (from: number, count: number) => Array.from({ length: count }, (_, index) => stop(from + index, "s"))

  const adopted = (metric: AdoptedEvent["metric"], before: number): AdoptedEvent => ({
    v: 1,
    ev: "adopted",
    at: at(10),
    proposal: "p",
    kind: "promote",
    rule: "r",
    subject: null,
    metric,
    before,
    expected: "down",
  })

  test("a metric expected down from 0 holds while it stays at 0 (D37)", () => {
    const after = evidence(turns(11, HELD_MIN_TURNS))
    expect(effect(adopted("correctionsPerTurn", 0), after, true)).toMatchObject({ now: 0, held: true })
    const corrected = evidence(turns(11, HELD_MIN_TURNS), [correction("s", 12)])
    expect(effect(adopted("correctionsPerTurn", 0), corrected, true)).toMatchObject({ held: false })
  })

  test("a metric expected down from above 0 holds only below it", () => {
    const after = evidence(turns(11, HELD_MIN_TURNS), [correction("s", 12)])
    expect(effect(adopted("correctionsPerTurn", 1 / HELD_MIN_TURNS), after, true)).toMatchObject({ held: false })
    expect(effect(adopted("correctionsPerTurn", 0.5), after, true)).toMatchObject({ held: true })
  })

  test("before and now are rounded to four decimals for the report (D48)", () => {
    // A correction in each of the first ten of thirty turns: one per three turns.
    const corrections = Array.from({ length: 10 }, (_, index) => correction("s", 11 + index))
    const after = evidence(turns(11, 30), corrections)
    expect(effect(adopted("correctionsPerTurn", 2 / 3), after, true)).toMatchObject({
      before: 0.6667,
      now: 0.3333,
      held: true,
    })
  })
})
