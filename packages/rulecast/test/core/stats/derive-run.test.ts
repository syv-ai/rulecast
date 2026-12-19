import { describe, expect, test } from "vitest"

import { derive, isRun } from "../../../src/core/stats/derive"
import { type FindingsRecord, findingsRecord, RUN_AGENT, type WriteOutcome } from "../../../src/core/stats/log"

const RULE = "backend/no-httpexception"
const FILE = "app/services/users.py"

let clock = 0

/** A `rulecast run` record in session `s`: RULE ran on FILE, and found `found`. */
function runRecord(found: [id: string, outcome: WriteOutcome][], s = "run:feat"): FindingsRecord {
  clock += 1000
  return {
    v: 1,
    at: new Date(Date.UTC(2026, 9, 1) + clock).toISOString(),
    s,
    a: RUN_AGENT,
    ev: "run",
    p: ".",
    files: [FILE],
    ran: { [RULE]: [0] },
    found: found.map(([id, o]) => ({ r: RULE, id, f: FILE, l: 3, o })),
    ign: [],
  }
}

describe("derive: a run is replayed like a stop within its session", () => {
  test("found at one run and gone at the session's next: fixed, one run later", () => {
    const [life] = derive([runRecord([["a", "blocked"]]), runRecord([])])
    expect(life).toMatchObject({ state: "fixed", turnsToFix: 1, blocks: 1, stopsPresent: 1 })
  })

  test("still there at the session's last run: ignored, like a finding left at a stop", () => {
    const [life] = derive([runRecord([["a", "delivered"]]), runRecord([["a", "delivered"]])])
    expect(life).toMatchObject({ state: "ignored", stopsPresent: 2, deliveries: 2 })
  })

  test("another session's run fixes nothing: each branch is its own session", () => {
    const lives = derive([runRecord([["a", "delivered"]], "run:feat"), runRecord([], "run:main")])
    expect(lives).toEqual([expect.objectContaining({ session: "run:feat", state: "ignored" })])
  })
})

describe("isRun", () => {
  test("a record or a life of the run agent is a run, whatever its session", () => {
    expect(isRun({ a: RUN_AGENT })).toBe(true)
    expect(isRun({ agent: RUN_AGENT })).toBe(true)
    expect(isRun({ a: "main" })).toBe(false)
    expect(isRun(derive([runRecord([["a", "delivered"]], "x")])[0]!)).toBe(true)
  })
})

describe("findingsRecord for a run", () => {
  test("is written even when no rule ran: like a stop, it is a checkpoint of its session", () => {
    const record = findingsRecord({
      session: "run:feat",
      agent: RUN_AGENT,
      ev: "run",
      project: "packages/api",
      at: new Date(Date.UTC(2026, 9, 1)),
      findings: [],
      ignored: [],
      ran: new Map(),
    })
    expect(record).toMatchObject({ ev: "run", a: RUN_AGENT, p: "packages/api", files: [], ran: {} })
  })
})
