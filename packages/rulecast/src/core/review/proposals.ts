import { createHash } from "node:crypto"

import type { AuditReport } from "../audit"
import { LAYERS, layerOf } from "../compile/layer"
import type { CompiledProject } from "../compile/project"
import type { CompiledRule } from "../compile/rule"
import type { DetectorRegistry } from "../detection/registry"
import { delivers, isDelivering } from "../detection/select"
import { effectiveFalsePositiveShare, NOISE_BUDGET, type RuleStats } from "../stats/derive"
import { plural } from "../text"
import type { Correction } from "./log"
import { type Metric, PROPOSAL_KINDS, type ProposalKind } from "./types"

/**
 * The deterministic half of a review's Plan step (PDCA): proposals derived on demand from the
 * evidence, the audit and the review log, never stored (a CQRS read model), so there is no queue to
 * drift. The developer adopts each one; nothing here changes a config.
 */
export interface Proposal {
  /** `proposalId`: the same on every checkout, worktree and CI machine. */
  id: string
  kind: ProposalKind
  rule: string | null
  /** For a repair without a rule: `<file>#<slug>` for a section, a diagnostic's text, or the conventions path. */
  subject: string | null
  from: string | null
  to: string | null
  why: string
  evidence: Record<string, number | string>
  /** What adopting it should move, and which way; null for a repair, whose effect is that it goes away. */
  expected: { metric: Metric; direction: "down" | "up" } | null
}

/** A promotion that meets every threshold but one a change elsewhere must clear first (D49). */
export interface BlockedProposal extends Proposal {
  /** What blocks it, e.g. `3 existing instances` or `unmeasured: llm rule`. */
  blockedBy: string
}

/** A review's proposals: what the developer decides, and what is shown for information only. */
export interface ProposalSet {
  proposed: Proposal[]
  /** Each with the id it would have once unblocked, so a decline of it holds then too. */
  blocked: BlockedProposal[]
  /**
   * Every proposed id before declined ones are left out: the evidence still raises these, so a
   * repair has held only once its id is not here; a decline hides a problem, it does not fix it (D50).
   */
  raised: ReadonlySet<string>
}

/**
 * A rule's existing instances in the project, or why they could not be counted: either blocks a
 * promotion to `error`, as surely as the other.
 */
export type Existing = number | { unmeasured: string }

/**
 * Blocking needs near-zero effective false positives (spec §3.4, as Tricorder promotes a check to
 * a compiler error): a blocked agent cannot ignore a finding.
 */
export const BLOCKING_MAX_EFP = 0.02
/** A rule holds once it has fired this often and its findings get fixed this share of the time (resolution beats firing). */
export const HOLDS_MIN_FIRED = 10
export const HOLDS_MIN_FIXED_SHARE = 0.8
/** A detector rule that fires in this many agent sessions is a mistake agents keep making: structure could rule it out (poka-yoke). */
export const GRADUATE_MIN_SESSIONS = 5

type Identity = Pick<Proposal, "kind" | "rule" | "subject" | "from" | "to">

/** The one definition of a proposal's id: the first 12 hex of the sha256 of `p|kind|rule|subject|from|to`. */
export function proposalId(p: string, identity: Identity): string {
  const { kind, rule, subject, from, to } = identity
  const text = [p, kind, rule, subject, from, to].map((part) => part ?? "").join("|")
  return createHash("sha256").update(text).digest("hex").slice(0, 12)
}

const percent = (share: number) => `${Math.round(share * 100)}%`

/** The layer above `layer` on the enforcer ladder, or null at the top. */
const layerAbove = (layer: (typeof LAYERS)[number]) => LAYERS[LAYERS.indexOf(layer) - 1] ?? null

/** Its findings get fixed (resolution beats firing). */
const holds = (stat: RuleStats) => stat.fired >= HOLDS_MIN_FIRED && stat.fixed / stat.fired >= HOLDS_MIN_FIXED_SHARE

/**
 * A warning that meets every threshold for blocking but the last, that none exist in the project:
 * the rules whose existing instances a review measures, as that costs a run over every file.
 */
export const meetsPromoteThresholds = (rule: CompiledRule, stat: RuleStats): boolean =>
  isDelivering(rule) &&
  rule.severity === "warning" &&
  holds(stat) &&
  effectiveFalsePositiveShare(stat.effectiveFalsePositives) <= BLOCKING_MAX_EFP

export interface ProposalInput {
  /** The project root relative to the repository top, as on records (FindingsRecord.p). */
  p: string
  project: CompiledProject
  registry: DetectorRegistry
  stats: readonly RuleStats[]
  audit: AuditReport
  /** The corrections in the review window. */
  corrections: readonly Correction[]
  /** Existing instances per rule, measured only for rules that meet every other promote threshold. */
  existing: ReadonlyMap<string, Existing>
  declined: ReadonlySet<string>
}

/** What blocks a promotion with these existing instances, or null when none exist. */
function blocker(existing: Existing | undefined): string | null {
  if (existing === 0) return null
  if (existing === undefined) return "unmeasured: not measured"
  return typeof existing === "number" ? plural(existing, "existing instance") : `unmeasured: ${existing.unmeasured}`
}

/**
 * Repair, demote, promote, graduate; then by rule id and subject. Declined ids and rules not in the
 * project are left out, of the blocked ones too.
 */
export function proposals(input: ProposalInput): ProposalSet {
  const { project, registry, audit } = input
  const rules = new Map(project.rules.map((rule) => [rule.id, rule]))
  const out: Omit<Proposal, "id">[] = []
  const blocked: Omit<BlockedProposal, "id">[] = []

  // repair
  for (const audited of audit.rules) {
    if (audited.proof !== "broken" && audited.proof !== "unproven") continue
    out.push({
      kind: "repair",
      rule: audited.id,
      subject: null,
      from: audited.proof,
      to: "proven",
      why:
        audited.proof === "broken"
          ? "an example fails: its enforcer does not do what its examples say"
          : "a bad or a good example is missing, so an enforcer that flags everything, or nothing, would pass",
      evidence: {
        proof: audited.proof,
        ...(audited.failures[0] === undefined ? {} : { failure: audited.failures[0] }),
      },
      expected: null,
    })
  }
  for (const diagnostic of audit.uncompiled) {
    out.push(repair(diagnostic, "it did not compile, so it enforces nothing"))
  }
  if (audit.coverage.state === "missing" && audit.coverage.path !== null) {
    out.push(repair(audit.coverage.path, "the config names a conventions doc that does not exist"))
  }
  // A section only a candidate covers is no repair: the candidate's promotion is the action (D38).
  for (const section of audit.coverage.sections) {
    if (section.state !== "uncovered") continue
    out.push(
      repair(`${section.file}#${section.slug}`, `nothing enforces "${section.title}" or records it as not checked`),
    )
  }

  // A rule over the noise budget is demoted, and nothing else is proposed for it: the demotion wins.
  const demoted = new Set<string>()
  for (const stat of input.stats) {
    const rule = rules.get(stat.rule)
    if (rule === undefined || !isDelivering(rule)) continue
    const evidence = {
      fired: stat.fired,
      fixed: stat.fixed,
      effectiveFalsePositiveRate: stat.effectiveFalsePositiveRate,
    }

    // demote: told in the rate's own numerator and denominator, the agents' findings (a run's are not noise).
    if (stat.overBudget) {
      const { count, fired } = stat.effectiveFalsePositives
      const blocking = rule.severity === "error"
      demoted.add(rule.id)
      out.push({
        kind: "demote",
        rule: rule.id,
        subject: null,
        from: rule.severity,
        to: blocking ? "warning" : "off",
        why: `${count} of its ${fired} agent findings (${percent(effectiveFalsePositiveShare(stat.effectiveFalsePositives))}) were left or silenced, over the ${percent(NOISE_BUDGET)} noise budget`,
        evidence: {
          agentFindings: fired,
          leftOrSilenced: count,
          effectiveFalsePositiveRate: stat.effectiveFalsePositiveRate,
        },
        // What the change moves (D37): un-blocking ends the blocks, switching off ends the noise.
        expected: { metric: blocking ? "blockedPerTurn" : "effectiveFalsePositiveRate", direction: "down" },
      })
      continue
    }

    // promote: a missing measure blocks it as surely as an instance does; a blocked one is shown, not dropped.
    if (meetsPromoteThresholds(rule, stat)) {
      const existing = input.existing.get(rule.id)
      const blockedBy = blocker(existing)
      const promote: Omit<Proposal, "id"> = {
        kind: "promote",
        rule: rule.id,
        subject: null,
        from: "warning",
        to: "error",
        why: `its findings get fixed and near-zero are left or silenced${blockedBy === null ? ", and none exist in the project" : ""}`,
        evidence: { ...evidence, existing: typeof existing === "number" ? existing : "unmeasured" },
        expected: { metric: "correctionsPerTurn", direction: "down" },
      }
      if (blockedBy === null) out.push(promote)
      else blocked.push({ ...promote, blockedBy })
    }

    // graduate
    const layer = layerOf(rule, registry)
    if (layer === "judgment" && holds(stat)) {
      out.push({
        kind: "graduate",
        rule: rule.id,
        subject: null,
        from: layer,
        to: "detector",
        why: "a model judges it, yet its findings get fixed: a detector could hold it for free",
        evidence,
        expected: { metric: "firedPerTurn", direction: "down" },
      })
    }
    if (layer === "detector" && stat.sessions >= GRADUATE_MIN_SESSIONS) {
      out.push({
        kind: "graduate",
        rule: rule.id,
        subject: null,
        from: layer,
        to: "structure",
        why: "agents keep making the mistake: an API or a type could make it impossible",
        evidence: { ...evidence, sessions: stat.sessions },
        expected: { metric: "firedPerTurn", direction: "down" },
      })
    }
  }

  // promote: a candidate once audit proves it, which is all a backtest-only rule can show.
  for (const audited of audit.rules) {
    const rule = rules.get(audited.id)
    if (rule === undefined || !rule.enabled || delivers(rule) || audited.proof !== "proven") continue
    out.push({
      kind: "promote",
      rule: rule.id,
      subject: null,
      from: "candidate",
      to: "warning",
      why: "audit proves it: it catches its bad example and passes its good one",
      evidence: { proof: audited.proof },
      expected: { metric: "correctionsPerTurn", direction: "down" },
    })
  }

  // graduate: the developer corrected what a rule already covers, so the rule's layer did not hold.
  const corrected = new Map<string, number>()
  for (const correction of input.corrections) {
    if (correction.outcome === "existing") corrected.set(correction.rule, (corrected.get(correction.rule) ?? 0) + 1)
  }
  for (const [id, count] of corrected) {
    const rule = rules.get(id)
    if (rule === undefined || !isDelivering(rule) || demoted.has(id)) continue
    const layer = layerOf(rule, registry)
    const above = layerAbove(layer)
    if (above === null) continue
    out.push({
      kind: "graduate",
      rule: rule.id,
      subject: null,
      from: layer,
      to: above,
      why: `the developer corrected what it already covers: the ${layer} layer let the mistake through`,
      evidence: { corrections: count },
      expected: { metric: "firedPerTurn", direction: "down" },
    })
  }

  return {
    proposed: settled(input, out),
    blocked: settled(input, blocked),
    raised: new Set(out.map((item) => proposalId(input.p, item))),
  }
}

/** Each with its id, once, declined ids left out; in PROPOSAL_KINDS order, then by rule and subject. */
function settled<T extends Omit<Proposal, "id">>(input: ProposalInput, items: readonly T[]): (T & { id: string })[] {
  const byId = new Map<string, T & { id: string }>()
  for (const item of items) {
    const id = proposalId(input.p, item)
    if (!input.declined.has(id) && !byId.has(id)) byId.set(id, { id, ...item })
  }
  const order = (a: string | null, b: string | null) => ((a ?? "") < (b ?? "") ? -1 : (a ?? "") > (b ?? "") ? 1 : 0)
  return [...byId.values()].sort(
    (a, b) =>
      PROPOSAL_KINDS.indexOf(a.kind) - PROPOSAL_KINDS.indexOf(b.kind) ||
      order(a.rule, b.rule) ||
      order(a.subject, b.subject),
  )
}

function repair(subject: string, why: string): Omit<Proposal, "id"> {
  return { kind: "repair", rule: null, subject, from: null, to: null, why, evidence: {}, expected: null }
}
