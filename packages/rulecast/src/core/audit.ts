import { type Layer, layerOf } from "./compile/layer"
import { type CompiledProject, diagnosticText } from "./compile/project"
import { type CompiledRule, proofRule } from "./compile/rule"
import { type Coverage, coverage } from "./coverage"
import type { DetectionContext } from "./detection/context"
import type { DetectorRegistry } from "./detection/registry"
import { type ExampleResult, runExamples, skippedResult } from "./examples"
import { proofKey, readProofs, recordable, writeProofs } from "./proof-cache"

/**
 * - `proven`: at least one bad and one good example, and every example passed through the enforcer.
 * - `unproven`: a bad or a good example is missing, so a check that flags everything, or nothing,
 *   would pass.
 * - `broken`: an example failed.
 * - `skipped`: a metered rule, run only with consent.
 * - `n/a`: structure or guidance: nothing runs.
 * - `off`: a disabled rule. Nothing runs, and it covers no convention.
 */
export type ProofStatus = "proven" | "unproven" | "broken" | "skipped" | "n/a" | "off"

export interface AuditedRule {
  id: string
  layer: Layer
  proof: ProofStatus
  /** The proof is a recorded result of an earlier run, not this one (external rules, without --ci). */
  recorded: boolean
  /** Why it is broken: `kind[index] path: failure`, one each. */
  failures: string[]
  provenance: boolean
}

/** One config's audit. */
export interface AuditReport {
  rules: AuditedRule[]
  /** Rules and rule repos that did not compile, as their diagnostics say it. A dead citation is one. */
  uncompiled: string[]
  coverage: Coverage
  /** Exit 0 exactly when true. */
  passed: boolean
}

export interface AuditInput {
  project: CompiledProject
  registry: DetectorRegistry
  detection: DetectionContext
  stateDir: string
  timeoutMs: number
  /** --yes: run metered rules' examples too. */
  metered: boolean
  /** --ci: run every external check for real and read no recorded proof. */
  fresh: boolean
  /** --strict: gaps fail too: unproven rules, and sections no delivering rule covers. */
  strict: boolean
}

function statusOf(result: ExampleResult): ProofStatus {
  if (result.skipped) return "skipped"
  if (result.outcomes.some((outcome) => !outcome.passed)) return "broken"
  const kinds = new Set(result.outcomes.map((outcome) => outcome.kind))
  return kinds.has("bad") && kinds.has("good") ? "proven" : "unproven"
}

/** Characters of what a finding matched shown with a failure: an external tool's stderr, on one line. */
const MATCHED_PREVIEW = 300

/**
 * Why each example failed. A `good` example that fired also says what the enforcer matched: for an
 * external check that is the tool's own stderr, which tells a tool that errored from one that found
 * a real break.
 */
function failuresOf(result: ExampleResult): string[] {
  return result.outcomes.flatMap((outcome) => {
    if (outcome.passed) return []
    // Every line, joined: a wrapper such as pre-commit prints the hook's name first and why it failed after.
    const matched =
      outcome.kind === "good"
        ? outcome.findings[0]?.text
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line !== "")
            .join(" / ")
        : undefined
    const shown = matched
      ? ` (${matched.length > MATCHED_PREVIEW ? `${matched.slice(0, MATCHED_PREVIEW)}…` : matched})`
      : ""
    return outcome.failures.map((failure) => `${outcome.kind}[${outcome.index}] ${outcome.path}: ${failure}${shown}`)
  })
}

/**
 * The rule table, proven: every rule's layer and whether its enforcer catches its bad example and
 * passes its good one, what did not compile, and which written conventions nothing accounts for. A
 * fitness function over the harness itself.
 */
export async function audit(input: AuditInput): Promise<AuditReport> {
  const { project, registry, detection, stateDir, timeoutMs } = input
  const recorded = await readProofs(stateDir)
  const kept = new Map<string, ExampleResult>()
  const rules: AuditedRule[] = []

  for (const rule of project.rules) {
    rules.push(await auditRule(rule))
  }
  await writeProofs(stateDir, kept)

  const uncompiled = project.diagnostics
    .filter((diagnostic) => diagnostic.level === "error")
    .map((diagnostic) => diagnosticText(diagnostic))
  const covered = await coverage(project)
  // A conventions doc the config names but that is gone is a broken config, not zero sections to cover.
  const broken = rules.some((rule) => rule.proof === "broken") || uncompiled.length > 0 || covered.state === "missing"
  // A strict mode turns warnings into failures: a section only a candidate covers is enforced by nothing yet (D46).
  const loose =
    rules.some((rule) => rule.proof === "unproven") || covered.sections.some((section) => section.state !== "covered")
  return {
    rules,
    uncompiled,
    coverage: covered,
    passed: !broken && !(input.strict && loose),
  }

  async function auditRule(rule: CompiledRule): Promise<AuditedRule> {
    const layer = layerOf(rule, registry)
    const base = { id: rule.id, layer, recorded: false, failures: [], provenance: rule.provenance !== null }
    if (!rule.enabled) return { ...base, proof: "off" }
    const proof = proofRule(rule)
    if (proof === null) return { ...base, proof: "n/a" }
    if (!input.metered && registry.get(proof.detector.kind)?.metered === true) {
      return { ...base, proof: statusOf(skippedResult(rule.id)) }
    }
    // Detector rules run in process and fast; only an external check, another tool, is recorded.
    const external = rule.enforcedBy?.kind === "external"
    const key = external ? await proofKey(proof, project.root) : null
    const earlier = key === null || input.fresh ? undefined : recorded.get(key)
    const result = earlier ?? (await runExamples({ detection, rule: proof, timeoutMs }))
    if (key !== null && recordable(result)) kept.set(key, result)
    return { ...base, proof: statusOf(result), recorded: earlier !== undefined, failures: failuresOf(result) }
  }
}
