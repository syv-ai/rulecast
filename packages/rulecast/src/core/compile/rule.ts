import path from "node:path"

import { sectionRange } from "../anchors"
import type { Config, Mode, RuleEntry, RuleExamples, RuleScope, Stage } from "../config/schema"
import type { DetectorRegistry } from "../detection/registry"
import { parseReportedAsync } from "../errors"
import { compileFilter, type FileFilter } from "../files"
import {
  parseReference,
  type ReferenceInput,
  type ReferenceRoot,
  type ReferenceSpec,
  ReferenceSyntaxError,
} from "../references"
import { CORE_VARIABLES, REMOVED_VARIABLES, templateVariables } from "../template"
import type { Match, Severity } from "../types"
import { isOlder, requiresNewerMessage, VERSION } from "../version"

export interface CompiledDetector {
  kind: string
  config: unknown
  captures: string[]
}

export interface CompiledRule {
  /** alias when set, else id: the name findings, dedupe and session state use. */
  id: string
  name: string
  description: string | null
  /** "local", or the rule repo label ("syv-ai/rulecast@v0.2.0"). */
  source: string
  /** In unattended mode, `error` for a rule with `escalate: true` or one the config's `unattended.escalate` names. */
  severity: Severity
  /**
   * How a finding of this rule is classified against the baseline (spec §8). `instance` — the
   * default, and every rule before 0.2 — is new when the match touches a changed line. `container`
   * is new when the node the match spans was not already violating the rule at the baseline.
   * `removed` inverts the question: a match is what the rule keeps, and a file with fewer matches
   * than at its baseline is one finding (baseline/removed.ts).
   */
  scope: RuleScope
  /**
   * Refuse the agent's write when this rule fires on what it is writing (spec §9, Guard). A rule
   * with `refuse_write: unattended` has it only when compiled for unattended mode.
   */
  refuseWrite: boolean
  /** false: switched off with `enabled: false`; never selected for an event (spec §4). */
  enabled: boolean
  /** `expect: quiet`: meant never to fire, so doctor does not flag it for running without firing. */
  expectQuiet: boolean
  stages: Stage[]
  /**
   * The rule's own `files`, `exclude` and type tags, as written (none: "", "^$", []), for `rulecast
   * list` and doctor; `matches` is what decides.
   */
  patterns: { files: string; exclude: string; types: string[]; typesOr: string[]; excludeTypes: string[] }
  matches(file: string): boolean
  detector: CompiledDetector | null
  message: string | null
  /** Delivered with any finding of the rule. Read it through `ruleContextFor` or `allRuleContext`. */
  context: ReferenceSpec[]
  /**
   * `context_by_rule`: sections delivered only with findings whose `ruleId` capture is the key, in
   * the order the config wrote them. Empty for a rule without the key.
   */
  contextByRule: ReadonlyMap<string, ReferenceSpec[]>
  /**
   * `rulecast fix` may apply this rule's fix: its detector says the config carries one, and the rule
   * has a `bad` example to prove it on. Hooks never apply one, whatever this says.
   */
  fixable: boolean
  /**
   * Inline good/bad examples, run by `rulecast test`. `null` when the rule declared none, which
   * `validate` and `test` report differently from a rule that declared an empty set.
   */
  examples: RuleExamples | null
  /**
   * `enforced_by`: what enforces the convention when no rulecast detector does. Such a rule has no
   * detector and no stages, so no hook, stats or run path ever selects it; `proofRule` is the only
   * way its examples run. null for a detector or touch rule.
   */
  enforcedBy: EnforcedBy | null
  provenance: Provenance | null
}

/**
 * `external`: another tool's check, `run` as the project wires it, with `proof` the `command`
 * detector its examples are run through. `structure`: an API or type that makes the mistake
 * impossible, so there is nothing to run.
 */
export type EnforcedBy =
  | { kind: "external"; run: string[]; proof: CompiledDetector }
  | { kind: "structure"; note: string }

export interface Provenance {
  /** The correction the rule came from, as one sentence about the code. */
  correction: string
  /** Where: a session, a pull request, a commit. */
  from: string | null
  /** Why no higher layer of the ladder (core/compile/layer.ts) holds the convention. */
  notHigher: string | null
}

/**
 * A rule that runs a detector. compileRule enforces the split — a rule with `detect` must also
 * have a `message` and an edit or verify stage; one without must have neither and must have
 * `context` — so selection can narrow to this and consumers stop asserting what it already knows.
 */
export type DetectorRule = CompiledRule & { detector: CompiledDetector; message: string }

/** A rule with no detector: it delivers its `context` when a matching file is touched. */
export type TouchRule = CompiledRule & { detector: null }

/** Whether this rule runs a detector, as a type guard so the narrowing survives a filter. */
export function isDetectorRule(rule: CompiledRule): rule is DetectorRule {
  return rule.detector !== null
}

/**
 * The detector rule a rule's examples run through: the one owner of that, for `rulecast test` and
 * `rulecast audit`. A detector rule is its own; an external rule's is its tool, run as a `command`
 * at verify; a structure or touch rule has none.
 */
export function proofRule(rule: CompiledRule): DetectorRule | null {
  if (isDetectorRule(rule)) return rule
  if (rule.enforcedBy?.kind !== "external") return null
  return { ...rule, detector: rule.enforcedBy.proof, message: rule.name, stages: ["verify"] }
}

/**
 * Detectors removed in 0.22.0: a check another tool runs is recorded with `enforced_by: external`,
 * and its own output explains itself, so rulecast no longer runs linters or git hooks as rules.
 */
const REMOVED_DETECTORS = new Set(["linter", "hook"])

/** Keys only a rule rulecast runs can use, refused on an `enforced_by` rule. */
const DETECTOR_ONLY_KEYS = ["message", "stages", "scope", "refuse_write", "expect", "context_by_rule"] as const

/**
 * An `enforced_by` rule's enforcer, or why it cannot be one. The external check is parsed by the
 * `command` detector's own schema, which owns what a run, an output and exit codes may be.
 */
async function compileEnforcedBy(
  data: RuleEntry & { name: string },
  context: RuleContext,
): Promise<EnforcedBy | string> {
  const enforced = data.enforced_by!
  if (data.detect) return "enforced_by replaces detect: use one"
  const runBy = "external" in enforced ? "its own tool" : "nothing"
  for (const key of DETECTOR_ONLY_KEYS) {
    if (data[key] !== undefined) return `${key} applies to rules rulecast runs; this one is run by ${runBy}`
  }
  if (!data.context?.length) return "enforced_by needs context: the section that states the convention it enforces"
  if ("structure" in enforced) {
    if (data.examples) return "a structure rule has nothing to run its examples through"
    return { kind: "structure", note: enforced.structure }
  }
  if ((data.examples?.baseline ?? []).length > 0) {
    return "baseline examples judge an edit; an external check judges a file"
  }
  const implementation = context.registry.get("command")
  if (!implementation) return 'enforced_by: external needs the "command" detector'
  const { run, cwd, output, rules, exit_codes } = enforced.external
  const raw = { run, output: output ?? "exit", cwd, rules, exit_codes }
  const defined = Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined))
  const parsed = await parseReportedAsync(implementation.schema, defined, "enforced_by.external")
  if (!parsed.success) return parsed.message
  return {
    kind: "external",
    run,
    proof: { kind: "command", config: parsed.data, captures: implementation.captures(parsed.data) },
  }
}

export interface RuleInput {
  /** A local rule, or a manifest rule with the config's override merged over it. */
  data: RuleEntry & { name: string }
  source: string
  /** Where `context` resolves: the project, unless the context came from a manifest. */
  contextRoot: ReferenceRoot
  /** Where `context_by_rule` resolves, which an override may write apart from `context`. Default: `contextRoot`. */
  contextByRuleRoot?: ReferenceRoot
}

export interface RuleContext {
  config: Config
  registry: DetectorRegistry
  /** The config's global files/exclude, applied before every rule's own. */
  global: FileFilter
  /** Reads an absolute path once per compile; null when missing. */
  read(file: string): Promise<string | null>
  /** Default: attended. */
  mode?: Mode
  /**
   * The project's directory, which rules' paths are relative to: a script's shebang there gives its
   * type when its name does not. Absent (a rule repo's manifest): types come from paths alone.
   */
  root?: string
}

/** A reference's ref without its anchor, for messages. */
function fileOf(spec: ReferenceSpec): string {
  return spec.anchor === null ? spec.ref : spec.ref.slice(0, spec.ref.length - spec.anchor.length - 1)
}

/**
 * The diagnostic for a rule that needs a newer rulecast, read from the raw rule before the strict
 * parse: a rule using a key added after this version must say "upgrade", not "unrecognized key".
 */
export function requiresNewer(raw: unknown): string | null {
  const minimum = (raw as { minimum_rulecast_version?: unknown } | null)?.minimum_rulecast_version
  if (typeof minimum !== "string" || !isOlder(VERSION, minimum)) return null
  return requiresNewerMessage(minimum)
}

/** What `fix` on a rule with no `bad` example becomes: the fix is dropped, the rule still runs. */
export const FIX_WITHOUT_EXAMPLE =
  "fix ignored: a rule with fix needs at least one bad example for rulecast test to apply it to"

/**
 * Why a `severity: candidate` rule cannot be one, or null. A candidate keeps its stages, detector and
 * examples, so promoting it is one word; it delivers nothing (dark launch), so whatever acts on a
 * delivery contradicts it, and only a detector can be backtested.
 */
function candidateProblem(data: RuleEntry, context: RuleContext): string | null {
  if (data.severity !== "candidate") return null
  if (!data.detect) return "a candidate needs a detector to backtest"
  const id = data.alias ?? data.id
  if (data.escalate === true || context.config.unattended.escalate.includes(id)) {
    return "a candidate delivers nothing to escalate"
  }
  if (data.refuse_write !== undefined && data.refuse_write !== false) return "a candidate delivers nothing to refuse"
  return null
}

/** A ready rule with what `validate` should warn about it, or the diagnostic message that disables it. */
export async function compileRule(
  input: RuleInput,
  context: RuleContext,
): Promise<{ rule: CompiledRule; warnings: string[] } | string> {
  const { data } = input
  const tooNew = requiresNewer(data)
  if (tooNew !== null) return tooNew

  const candidate = candidateProblem(data, context)
  if (candidate !== null) return candidate

  const warnings: string[] = []
  let enforcedBy: EnforcedBy | null = null
  if (data.enforced_by) {
    const compiled = await compileEnforcedBy(data, context)
    if (typeof compiled === "string") return compiled
    enforcedBy = compiled
  }
  let detector: CompiledDetector | null = null
  let hasFix = false
  let defaultStages: Stage[] = ["touch"]
  if (data.detect) {
    const [kind, rawConfig] = Object.entries(data.detect)[0]!
    const implementation = context.registry.get(kind)
    if (!implementation) {
      return REMOVED_DETECTORS.has(kind)
        ? `unknown detector "${kind}": removed in 0.22.0, use enforced_by: external`
        : `unknown detector "${kind}"`
    }
    // Asked of the detector, not of its kind name: a plugin that can fix needs no edit here.
    if (
      implementation.fixable === undefined &&
      typeof rawConfig === "object" &&
      rawConfig !== null &&
      "fix" in rawConfig
    ) {
      const kinds = context.registry.kinds().filter((name) => context.registry.get(name)?.fixable !== undefined)
      return `fix is supported by ${kinds.join(" and ")} rules only; ${kind} cannot apply one`
    }
    // Detector schemas may refine asynchronously: ast-grep compiles the rule object against the
    // real parser, which it loads on demand (plan 5a). A synchronous schema is unaffected.
    const parsed = await parseReportedAsync(implementation.schema, rawConfig ?? {}, `detect.${kind}`)
    if (!parsed.success) return parsed.message
    detector = { kind, config: parsed.data, captures: implementation.captures(parsed.data) }
    defaultStages = implementation.events(parsed.data)
    hasFix = implementation.fixable?.(parsed.data) === true
  }
  // An enforced_by rule is never selected for an event: its enforcer runs elsewhere.
  const stages: Stage[] = enforcedBy !== null ? [] : (data.stages ?? context.config.defaultStages ?? defaultStages)

  if (stages.includes("commit-msg")) {
    // A commit message is no file in the project: rulecast run --commit-msg hands it to the
    // detector as text, so only a detector that judges the content it is given can read it (#79).
    if (stages.length > 1)
      return "stages [commit-msg] judge the commit message: it cannot share a rule with other stages"
    const implementation = detector === null ? undefined : context.registry.get(detector.kind)
    const readsText = implementation?.guards === true || implementation?.takesContent?.(detector?.config) === true
    // A whole-file detector (path) judges where a file is, and a message is nowhere.
    if (!detector || !readsText || implementation?.wholeFile === true) {
      return "stages [commit-msg] need a detector that judges the text it is given, such as regex or ast-grep"
    }
    // The commit-msg hook runs on every commit of every teammate: a commit should not cost money.
    if (implementation?.metered === true)
      return `stages [commit-msg] cannot use ${detector.kind}, which costs money on every commit`
    const fileKeys = [data.files, data.exclude, data.types, data.types_or, data.exclude_types]
    if (fileKeys.some((value) => value !== undefined))
      return "a commit-msg rule judges the message: leave out files, exclude and the type tags"
    if (hasFix) return "fix does not apply to a commit message: rulecast fix rewrites files"
    if (data.refuse_write) return "refuse_write does not apply to a commit message"
    if (data.scope !== undefined) return "scope does not apply to a commit message: it is judged whole"
  }

  if (detector) {
    if (data.message === undefined) return "rules with detect need a message"
    if (!stages.includes("edit") && !stages.includes("verify") && !stages.includes("commit-msg")) {
      return "stages [touch] never run the detector: add edit or verify, or remove detect"
    }
    if (data.refuse_write) {
      // Refusing happens before the write, so the detector must judge content it is handed rather
      // than a path it reads: a linter, a command or a model would judge the file as it still is.
      if (context.registry.get(detector.kind)?.guards !== true) {
        return `refuse_write needs a detector that can judge a file before it is written; ${detector.kind} cannot`
      }
      if (!stages.includes("edit")) return "refuse_write needs edit among the rule's stages"
    }
    if (data.scope === "removed") {
      // Counting at the baseline means measuring content that is no longer on disk (a commit's) or
      // soon will not be (a snapshot's), through `read`; a whole-file match has nothing to count.
      const implementation = context.registry.get(detector.kind)
      if (implementation?.guards !== true || implementation.wholeFile === true || implementation.metered === true) {
        return `scope: removed needs a detector that reads the file's content and reports each match in it; ${detector.kind} cannot`
      }
      // A session's baseline is a snapshot: line hashes, with the content gone. Its count is taken
      // on touch, by the edit-stage rules only (baseline/stage.ts).
      if (!stages.includes("edit")) return "scope: removed needs edit among the rule's stages"
      if (data.refuse_write) {
        return "refuse_write cannot be combined with scope: removed: its matches are what the rule keeps"
      }
      // A fix would rewrite the very matches the rule counts, and its removal would be the finding.
      if (hasFix) return "fix cannot be combined with scope: removed: its matches are what the rule keeps"
    }
    const known = new Set<string>([
      ...CORE_VARIABLES,
      ...detector.captures,
      ...(data.scope === "removed" ? REMOVED_VARIABLES : []),
    ])
    const unknown = templateVariables(data.message).find((name) => !known.has(name))
    if (unknown) return `unknown template variable "${unknown}"`
  } else if (enforcedBy === null) {
    if (data.refuse_write) return "refuse_write needs detect: there is nothing to refuse a write for"
    if (data.scope) return "scope needs detect: there is nothing to classify"
    if (data.examples) return "examples need detect: there is nothing to run them against"
    if (data.expect) return "expect: quiet needs detect: a rule without a detector never fires"
    if (stages.some((stage) => stage !== "touch")) return "rules without detect need stages: [touch]"
    if (data.message !== undefined) return "message needs detect"
    if (!data.context?.length) return "rules without detect need context"
  }

  const filter = compileFilter({
    files: data.files ?? "",
    exclude: data.exclude ?? "^$",
    types: data.types ?? ["file"],
    typesOr: data.types_or ?? [],
    excludeTypes: data.exclude_types ?? [],
    ...(context.root === undefined ? {} : { root: context.root }),
  })
  if (typeof filter === "string") return filter

  // An example the rule would never be given is an example that passes for the wrong reason. This
  // checks the rule's own filter, not the project's global one: the example documents the rule.
  const examples = data.examples
  for (const example of [...(examples?.good ?? []), ...(examples?.bad ?? []), ...(examples?.baseline ?? [])]) {
    if (!filter(example.path)) return `example path "${example.path}" does not match this rule's files`
  }
  // A line past the end can never be found, so the example could only ever fail — and the author
  // would read the failure as the rule's.
  for (const [index, example] of (examples?.bad ?? []).entries()) {
    const pinned = example.expect?.lines ?? []
    const past = beyondEnd(pinned, example.code)
    if (past !== null) return `example bad[${index}] expects line ${past}; its code has ${lines(example.code)}`
    // Each finding starts on one line, so fewer findings than distinct lines can never pass.
    const distinct = new Set(pinned).size
    const count = example.expect?.count
    if (count !== undefined && count < distinct) {
      return `example bad[${index}] expects ${plural(count, "finding")} on ${plural(distinct, "line")}; a finding starts on one line`
    }
  }
  for (const [index, example] of (examples?.baseline ?? []).entries()) {
    const past = beyondEnd([...example.expect.new, ...example.expect.preexisting], example.after)
    if (past !== null) {
      return `example baseline[${index}] expects line ${past}; its after has ${lines(example.after)}`
    }
  }

  const references = await compileReferences(data.context ?? [], context, input.contextRoot, "")
  if (typeof references === "string") return references

  const contextByRule = new Map<string, ReferenceSpec[]>()
  if (data.context_by_rule !== undefined) {
    if (detector === null || !detector.captures.includes("ruleId")) {
      return `context_by_rule needs a detector that reports rule ids; ${detector?.kind ?? "a rule without detect"} does not`
    }
    for (const [ruleId, value] of Object.entries(data.context_by_rule)) {
      const prefix = `context_by_rule.${ruleId}: `
      const root = input.contextByRuleRoot ?? input.contextRoot
      const specs = await compileReferences(Array.isArray(value) ? value : [value], context, root, prefix)
      if (typeof specs === "string") return specs
      contextByRule.set(ruleId, specs)
    }
  }

  // A fix is applied without anyone reading it first, so it has to have been seen to work: a rule
  // with no bad example keeps running, but `rulecast fix` leaves its findings alone. An error would
  // switch the rule off in every hook over a check only `rulecast fix` needs.
  const bad = data.examples?.bad ?? []
  if (hasFix && bad.length === 0) warnings.push(FIX_WITHOUT_EXAMPLE)
  if (!hasFix && bad.some((example) => example.fixed !== undefined)) {
    warnings.push("fixed is only checked for rules with fix")
  }

  const { global } = context
  const id = data.alias ?? data.id
  const unattended = context.mode === "unattended"
  const escalated = data.escalate === true || context.config.unattended.escalate.includes(id)
  const rule: CompiledRule = {
    id,
    name: data.name,
    description: data.description ?? null,
    source: input.source,
    severity: unattended && escalated ? "error" : (data.severity ?? "error"),
    scope: data.scope ?? "instance",
    refuseWrite: data.refuse_write === true || (unattended && data.refuse_write === "unattended"),
    enabled: data.enabled !== false,
    expectQuiet: data.expect === "quiet",
    stages,
    patterns: {
      files: data.files ?? "",
      exclude: data.exclude ?? "^$",
      types: data.types ?? [],
      typesOr: data.types_or ?? [],
      excludeTypes: data.exclude_types ?? [],
    },
    matches: (file) => global(file) && filter(file),
    detector,
    message: data.message ?? null,
    context: references,
    contextByRule,
    fixable: hasFix && bad.length > 0,
    examples: data.examples ?? null,
    enforcedBy,
    provenance:
      data.provenance === undefined
        ? null
        : {
            correction: data.provenance.correction,
            from: data.provenance.from ?? null,
            notHigher: data.provenance.not_higher ?? null,
          },
  }
  return { rule, warnings }
}

/**
 * References parsed and checked against their root: each file exists and each anchor is a section
 * in it. The first problem, prefixed with `prefix`, when there is one.
 */
export async function compileReferences(
  inputs: readonly ReferenceInput[],
  context: RuleContext,
  root: ReferenceRoot,
  prefix: string,
): Promise<ReferenceSpec[] | string> {
  const specs: ReferenceSpec[] = []
  for (const reference of inputs) {
    let spec: ReferenceSpec
    try {
      spec = parseReference(reference, context.config.context.mode, root)
    } catch (error) {
      if (error instanceof ReferenceSyntaxError) return `${prefix}${error.message}`
      throw error
    }
    const text = await context.read(path.resolve(root.dir, spec.path))
    if (text === null) return `${prefix}referenced file not found: ${fileOf(spec)}`
    if (spec.anchor !== null && !sectionRange(text, spec.anchor)) {
      return `${prefix}anchor "#${spec.anchor}" not found in ${fileOf(spec)}`
    }
    specs.push(spec)
  }
  return specs
}

/** `specs` in order, each `ref` once. */
function uniqueRefs(specs: Iterable<ReferenceSpec>): ReferenceSpec[] {
  const seen = new Map<string, ReferenceSpec>()
  for (const spec of specs) if (!seen.has(spec.ref)) seen.set(spec.ref, spec)
  return [...seen.values()]
}

/**
 * The references a rule delivers with these findings of it: its own `context`, then the
 * `context_by_rule` sections of each lint rule among them, in the order they first fired. Each ref
 * once.
 */
export function ruleContextFor(rule: CompiledRule, matches: readonly Match[]): ReferenceSpec[] {
  if (rule.contextByRule.size === 0) return rule.context
  const fired = new Set(matches.map((match) => match.captures.ruleId ?? ""))
  return uniqueRefs([rule.context, ...[...fired].map((ruleId) => rule.contextByRule.get(ruleId) ?? [])].flat())
}

/** Every reference the rule can deliver, with no findings to pick by: for `list` and SARIF. */
export function allRuleContext(rule: CompiledRule): ReferenceSpec[] {
  return uniqueRefs([rule.context, ...rule.contextByRule.values()].flat())
}

/**
 * What one finding points to: the project's section for its lint rule when `context_by_rule` maps
 * one, else the tool's own page, else nothing.
 */
export function findingDocs(rule: CompiledRule, match: Match): { spec: ReferenceSpec } | { url: string } | null {
  const mapped = rule.contextByRule.get(match.captures.ruleId ?? "")?.[0]
  if (mapped !== undefined) return { spec: mapped }
  return match.docs !== undefined ? { url: match.docs } : null
}

/**
 * Lines in an example's code, not counting the empty one after a final newline. Empty code is one
 * line: a finding about the file itself, a `path` rule's, is on line 1 of an empty file.
 */
function lineCount(code: string): number {
  const lines = code.split(/\r?\n/)
  return Math.max(1, lines.at(-1) === "" ? lines.length - 1 : lines.length)
}

const plural = (count: number, word: string) => `${count} ${count === 1 ? word : `${word}s`}`

const lines = (code: string) => plural(lineCount(code), "line")

function beyondEnd(lines: readonly number[], code: string): number | null {
  const count = lineCount(code)
  return lines.find((line) => line > count) ?? null
}
