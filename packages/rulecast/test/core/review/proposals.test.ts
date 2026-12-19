import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, test } from "vitest"

import type { AuditedRule, AuditReport, ProofStatus } from "../../../src/core/audit"
import type { CompiledProject } from "../../../src/core/compile/project"
import type { CompiledRule } from "../../../src/core/compile/rule"
import type { Coverage, CoveredSection } from "../../../src/core/coverage"
import { appendReviewEvents, type Correction, readReviewLog } from "../../../src/core/review/log"
import {
  BLOCKING_MAX_EFP,
  type Existing,
  GRADUATE_MIN_SESSIONS,
  HOLDS_MIN_FIRED,
  HOLDS_MIN_FIXED_SHARE,
  type Proposal,
  proposalId,
  proposals,
} from "../../../src/core/review/proposals"
import type { RuleStats } from "../../../src/core/stats/derive"
import { registry } from "../../helpers/fixture"
import { rule } from "../../helpers/rules"

const LLM = { kind: "llm", config: { prompt: "x" }, captures: [] }

const stats = (id: string, extra: Partial<RuleStats> = {}): RuleStats => ({
  rule: id,
  fired: 0,
  blocked: 0,
  refused: 0,
  fixed: 0,
  ignored: 0,
  suppressed: 0,
  suppressAttempted: 0,
  prevented: 0,
  open: 0,
  repeated: 0,
  medianTurnsToFix: null,
  repeatRate: 0,
  suppressionRate: 0,
  noisy: [],
  effectiveFalsePositives: { count: 0, fired: 0 },
  effectiveFalsePositiveRate: 0,
  overBudget: false,
  sessions: 0,
  ...extra,
})

/** Meets every promote threshold but `existing`: 1 of 50 agent findings left is exactly BLOCKING_MAX_EFP. */
const promotable = (id: string) =>
  stats(id, {
    fired: 50,
    fixed: 40,
    effectiveFalsePositives: { count: BLOCKING_MAX_EFP * 50, fired: 50 },
    effectiveFalsePositiveRate: 0.02,
  })

const audited = (id: string, proof: ProofStatus): AuditedRule => ({
  id,
  layer: "detector",
  proof,
  recorded: false,
  failures: [],
  provenance: false,
})

const coverage = (sections: CoveredSection[] = [], extra: Partial<Coverage> = {}): Coverage => ({
  state: "own",
  path: "docs/conventions.md",
  declaredBy: null,
  sections,
  ...extra,
})

const section = (slug: string, coveredBy: string[] = []): CoveredSection => ({
  file: "docs/conventions.md",
  slug,
  title: slug,
  coveredBy,
  state: coveredBy.length === 0 ? "uncovered" : "covered",
})

const project = (rules: CompiledRule[]): CompiledProject =>
  ({ root: "/repo", rules, diagnostics: [] }) as unknown as CompiledProject

interface Input {
  p?: string
  rules: CompiledRule[]
  stats?: RuleStats[]
  audit?: Partial<AuditReport>
  corrections?: Correction[]
  existing?: Record<string, Existing>
  declined?: Set<string>
}

function propose(input: Input): Proposal[] {
  return proposalSet(input).proposed
}

function proposalSet(input: Input) {
  return proposals({
    p: input.p ?? ".",
    project: project(input.rules),
    registry,
    stats: input.stats ?? [],
    audit: { rules: [], uncompiled: [], coverage: coverage(), passed: true, ...input.audit },
    corrections: input.corrections ?? [],
    existing: new Map(Object.entries(input.existing ?? {})),
    declined: input.declined ?? new Set(),
  })
}

const summary = (list: Proposal[]) =>
  list.map(({ kind, rule, subject, from, to }) => ({ kind, rule, subject, from, to }))

const existingCorrection = (ruleId: string, s = "s1"): Correction => ({
  v: 1,
  ev: "correction",
  at: "2026-12-19T10:00:00.000Z",
  turnAt: "2026-12-19T09:00:00.000Z",
  p: ".",
  s,
  sentence: "Services raise domain exceptions.",
  outcome: "existing",
  rule: ruleId,
  layer: null,
})

describe("proposal ids", () => {
  test("the same rule in two projects has two ids; each is stable and 12 hex", () => {
    const input = { rules: [rule({ id: "r", severity: "warning" })], stats: [promotable("r")], existing: { r: 0 } }
    const [top] = propose(input)
    const [nested] = propose({ ...input, p: "packages/api" })
    expect(top!.id).toMatch(/^[0-9a-f]{12}$/)
    expect(nested!.id).not.toBe(top!.id)
    expect(propose(input)[0]!.id).toBe(top!.id)
    expect(top!.id).toBe(proposalId(".", { kind: "promote", rule: "r", subject: null, from: "warning", to: "error" }))
  })

  test("a proposal declined in the review log is left out", async () => {
    const input = { rules: [rule({ id: "r", severity: "warning" })], stats: [promotable("r")], existing: { r: 0 } }
    const [shown] = propose(input)
    const root = await mkdtemp(path.join(tmpdir(), "rulecast-proposals-"))
    await appendReviewEvents(root, [{ v: 1, ev: "declined", at: "2026-12-19T10:00:00.000Z", proposal: shown!.id }])
    const { state } = await readReviewLog(root)
    expect(propose({ ...input, declined: state.declined })).toEqual([])
    // Still raised: what a repair's effect is judged by (D50).
    expect([...proposalSet({ ...input, declined: state.declined }).raised]).toEqual([shown!.id])
    expect(propose({ ...input, p: "packages/api", declined: state.declined })).toHaveLength(1)
  })
})

describe("repair", () => {
  test("broken and unproven proofs, what did not compile, uncovered sections and a missing doc", () => {
    const list = propose({
      rules: [rule({ id: "a" }), rule({ id: "b" }), rule({ id: "c" })],
      audit: {
        rules: [audited("a", "broken"), audited("b", "unproven"), audited("c", "proven")],
        uncompiled: ["local (x): unknown detector"],
        coverage: coverage([section("errors"), section("naming"), section("services", ["c"])]),
      },
    })
    expect(summary(list)).toEqual([
      { kind: "repair", rule: null, subject: "docs/conventions.md#errors", from: null, to: null },
      { kind: "repair", rule: null, subject: "docs/conventions.md#naming", from: null, to: null },
      { kind: "repair", rule: null, subject: "local (x): unknown detector", from: null, to: null },
      { kind: "repair", rule: "a", subject: null, from: "broken", to: "proven" },
      { kind: "repair", rule: "b", subject: null, from: "unproven", to: "proven" },
    ])
    expect(list.every((item) => item.expected === null)).toBe(true)
    expect(new Set(list.map((item) => item.id)).size).toBe(list.length)
  })

  test("a section only a candidate covers: no repair, the candidate's promotion is the action (D38)", () => {
    const list = propose({
      rules: [rule({ id: "c", severity: "candidate" })],
      audit: { coverage: coverage([{ ...section("errors", ["c"]), state: "candidate" }]) },
    })
    expect(list).toEqual([])
  })

  test("a conventions doc the config names but that is gone", () => {
    const list = propose({ rules: [], audit: { coverage: coverage([], { state: "missing" }) } })
    expect(summary(list)).toEqual([
      { kind: "repair", rule: null, subject: "docs/conventions.md", from: null, to: null },
    ])
  })
})

describe("demote", () => {
  test("over the noise budget: error to warning, warning to off", () => {
    const over = {
      fired: 10,
      effectiveFalsePositives: { count: 2, fired: 6 },
      effectiveFalsePositiveRate: 0.33,
      overBudget: true,
    }
    const list = propose({
      rules: [rule({ id: "e", severity: "error" }), rule({ id: "w", severity: "warning" })],
      stats: [stats("e", over), stats("w", over)],
    })
    expect(summary(list)).toEqual([
      { kind: "demote", rule: "e", subject: null, from: "error", to: "warning" },
      { kind: "demote", rule: "w", subject: null, from: "warning", to: "off" },
    ])
    // Un-blocking moves the blocks, not the noise; switching it off ends the noise (D37).
    expect(list[0]!.expected).toEqual({ metric: "blockedPerTurn", direction: "down" })
    expect(list[1]!.expected).toEqual({ metric: "effectiveFalsePositiveRate", direction: "down" })
  })

  test("its why and evidence count the agents' findings, as the rate does, not every one fired", () => {
    const [demote] = propose({
      rules: [rule({ id: "w", severity: "warning" })],
      stats: [
        stats("w", {
          fired: 8,
          fixed: 5,
          effectiveFalsePositives: { count: 2, fired: 6 },
          effectiveFalsePositiveRate: 0.33,
          overBudget: true,
        }),
      ],
    })
    expect(demote!.why).toBe("2 of its 6 agent findings (33%) were left or silenced, over the 10% noise budget")
    expect(demote!.evidence).toEqual({ agentFindings: 6, leftOrSilenced: 2, effectiveFalsePositiveRate: 0.33 })
  })

  test("a rule over the budget is demoted, not graduated, in the same report", () => {
    const over = { effectiveFalsePositives: { count: 5, fired: 10 }, effectiveFalsePositiveRate: 0.5, overBudget: true }
    const list = propose({
      rules: [rule({ id: "d", severity: "warning" }), rule({ id: "j", severity: "warning", detector: LLM })],
      stats: [
        stats("d", { fired: 10, sessions: GRADUATE_MIN_SESSIONS, ...over }),
        stats("j", { fired: 10, fixed: 8, ...over }),
      ],
      corrections: [existingCorrection("d")],
    })
    expect(list.map(({ kind, rule }) => `${kind}:${rule}`)).toEqual(["demote:d", "demote:j"])
  })

  test("within budget, a rule switched off or a candidate: nothing", () => {
    const over = { fired: 10, effectiveFalsePositiveRate: 0.2, overBudget: true }
    expect(
      propose({
        rules: [rule({ id: "ok" }), rule({ id: "off", enabled: false }), rule({ id: "c", severity: "candidate" })],
        stats: [stats("ok", { fired: 10, effectiveFalsePositiveRate: 0.1 }), stats("off", over), stats("c", over)],
      }),
    ).toEqual([])
  })
})

describe("promote", () => {
  const warning = [rule({ id: "r", severity: "warning" })]

  test("warning to error when every threshold is met and nothing exists", () => {
    const list = propose({ rules: warning, stats: [promotable("r")], existing: { r: 0 } })
    expect(summary(list)).toEqual([{ kind: "promote", rule: "r", subject: null, from: "warning", to: "error" }])
    expect(list[0]!.expected).toEqual({ metric: "correctionsPerTurn", direction: "down" })
    expect(list[0]!.evidence).toMatchObject({ fired: 50, fixed: 40, existing: 0 })
  })

  test.each([
    ["too few fired", { fired: HOLDS_MIN_FIRED - 1, fixed: HOLDS_MIN_FIRED - 1 }],
    // 0.024 shows as 0.02 to two decimals, yet is over the threshold.
    ["too noisy", { effectiveFalsePositives: { count: 12, fired: 500 }, effectiveFalsePositiveRate: 0.02 }],
    ["too few fixed", { fixed: Math.ceil(50 * HOLDS_MIN_FIXED_SHARE) - 1 }],
  ])("a threshold missed blocks it: %s", (_, miss) => {
    expect(propose({ rules: warning, stats: [{ ...promotable("r"), ...miss }], existing: { r: 0 } })).toEqual([])
  })

  test.each([
    ["one existing instance", { r: 1 }, "1 existing instance", 1],
    ["three", { r: 3 }, "3 existing instances", 3],
    ["not measured", {}, "unmeasured: not measured", "unmeasured"],
    ["metered", { r: { unmeasured: "llm rule" } }, "unmeasured: llm rule", "unmeasured"],
  ])("existing instances block it, shown with what blocks it (D49): %s", (_, existing, blockedBy, shown) => {
    const { proposed, blocked } = proposalSet({ rules: warning, stats: [promotable("r")], existing })
    expect(proposed).toEqual([])
    const id = proposalId(".", { kind: "promote", rule: "r", subject: null, from: "warning", to: "error" })
    expect(blocked).toEqual([
      expect.objectContaining({
        id,
        kind: "promote",
        rule: "r",
        from: "warning",
        to: "error",
        blockedBy,
        evidence: expect.objectContaining({ existing: shown }),
        expected: { metric: "correctionsPerTurn", direction: "down" },
      }),
    ])
    expect(blocked[0]!.why).not.toContain("none exist")
  })

  test("a declined blocked promotion is left out; a threshold missed is not blocked, just not proposed", () => {
    const input = { rules: warning, stats: [promotable("r")], existing: { r: 2 } }
    const [blocked] = proposalSet(input).blocked
    expect(proposalSet({ ...input, declined: new Set([blocked!.id]) }).blocked).toEqual([])
    const missed = { ...promotable("r"), fixed: 0 }
    expect(proposalSet({ ...input, stats: [missed] })).toMatchObject({ proposed: [], blocked: [] })
  })

  test("a candidate to warning once audit proves it", () => {
    const candidate = [rule({ id: "c", severity: "candidate" })]
    expect(summary(propose({ rules: candidate, audit: { rules: [audited("c", "proven")] } }))).toEqual([
      { kind: "promote", rule: "c", subject: null, from: "candidate", to: "warning" },
    ])
    expect(propose({ rules: candidate, audit: { rules: [audited("c", "unproven")] } })).toEqual([
      expect.objectContaining({ kind: "repair", rule: "c" }),
    ])
  })
})

describe("graduate", () => {
  test("an llm rule fixed most of the time to a detector", () => {
    const llm = [rule({ id: "j", severity: "warning", detector: LLM })]
    const fixedMostly = stats("j", { fired: 10, fixed: 8 })
    expect(summary(propose({ rules: llm, stats: [fixedMostly] }))).toEqual([
      { kind: "graduate", rule: "j", subject: null, from: "judgment", to: "detector" },
    ])
    expect(propose({ rules: llm, stats: [{ ...fixedMostly, fixed: 7 }] })).toEqual([])
    expect(propose({ rules: llm, stats: [{ ...fixedMostly, fired: 9 }] })).toEqual([])
  })

  test("a detector rule that keeps firing across sessions to structure", () => {
    const detector = [rule({ id: "d", severity: "warning" })]
    const list = propose({ rules: detector, stats: [stats("d", { fired: 6, sessions: GRADUATE_MIN_SESSIONS })] })
    expect(summary(list)).toEqual([{ kind: "graduate", rule: "d", subject: null, from: "detector", to: "structure" }])
    expect(list[0]!.expected).toEqual({ metric: "firedPerTurn", direction: "down" })
    expect(
      propose({ rules: detector, stats: [stats("d", { fired: 6, sessions: GRADUATE_MIN_SESSIONS - 1 })] }),
    ).toEqual([])
  })

  test("a correction an existing rule already covered: that rule, one layer up, once", () => {
    const list = propose({
      rules: [rule({ id: "d", severity: "warning" })],
      corrections: [existingCorrection("d"), existingCorrection("d", "s2"), existingCorrection("gone")],
    })
    expect(summary(list)).toEqual([{ kind: "graduate", rule: "d", subject: null, from: "detector", to: "external" }])
    expect(list[0]!.evidence).toMatchObject({ corrections: 2 })
  })
})

describe("what is not proposed, and the order", () => {
  test("a rule no longer in the project gets nothing", () => {
    const over = stats("gone", { fired: 10, effectiveFalsePositiveRate: 0.5, overBudget: true, sessions: 9 })
    expect(propose({ rules: [], stats: [over, promotable("gone")], existing: { gone: 0 } })).toEqual([])
  })

  test("repair, demote, promote, graduate; then by rule and subject", () => {
    const list = propose({
      rules: [
        rule({ id: "z", severity: "warning" }),
        rule({ id: "a", severity: "error" }),
        rule({ id: "b", severity: "warning" }),
      ],
      stats: [
        stats("z", { fired: 6, sessions: 5 }),
        stats("a", { fired: 10, effectiveFalsePositiveRate: 0.3, overBudget: true }),
        promotable("b"),
      ],
      audit: { rules: [audited("z", "broken")] },
      existing: { b: 0 },
    })
    expect(list.map(({ kind, rule }) => `${kind}:${rule}`)).toEqual(["repair:z", "demote:a", "promote:b", "graduate:z"])
  })
})
