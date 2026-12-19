import { renderAgentText } from "../../core/delivery/render-agent"
import { disabledCount, disabledText } from "../../core/disabled"
import { FINDING_ID_VERSION } from "../../core/finding-id"
import type { Delivery, Finding, Severity } from "../../core/types"
import { VERSION } from "../../core/version"
import { renderBacklog, summarise } from "./backlog"
import { EXIT, SCHEMA_VERSION } from "./contract"

export const CLI_FORMATS = ["terminal", "agent", "json", "sarif"] as const
export type CliFormat = (typeof CLI_FORMATS)[number]

export interface FormatOptions {
  maxMatchesPerRule: number
  /** Print the per-finding lines. False for `--summary`, where the list is the noise. */
  findings?: boolean
  /** Append the adoption backlog. True for `--all-files` and `--summary`. */
  backlog?: boolean
  /** What was checked, so that "no findings" can never mean "nothing was looked at". Absent: not said. */
  checked?: { files: number; selection: "staged" | "files" | "all" | "range" | "session" }
  /** Findings a `rulecast-ignore` comment dropped: counted under the backlog, listed in json. */
  ignored?: { id?: string; rule: string; file: string; line: number; reason: string }[]
  /** Rules left out because their detector is metered (a staged run, or --no-llm) and they matched a checked file. */
  skipped?: string[]
  /** False when some rules did not run (exit 3): json's `complete`, SARIF's `executionSuccessful`. Absent: true. */
  complete?: boolean
  /** SARIF's `tool.driver.rules`, for the rules with findings. Absent: ids only. */
  rules?: RuleMetadata[]
  /** The committed baseline this run classified against; absent or null when it used none. */
  baseline?: BaselineUse | null
  /** Several projects: each one's committed baseline, by root. Replaces `baseline` in json. */
  baselines?: { root: string; baseline: BaselineUse | null }[]
  /** Several projects: SARIF writes one run per entry. Absent: one run, from the delivery and `rules`. */
  runs?: SarifRun[]
  /** Keys a command adds after json's own (`rulecast fix`'s `fixed`, `changedFiles`). Additive only. */
  extra?: Record<string, unknown>
}

/** What a run made of `.rulecast/baseline.json`: json's `baseline` key, and the stale line. */
export interface BaselineUse {
  file: string
  /** Ids in the file. */
  entries: number
  /** Of those, found again by this run. */
  matched: number
  /** No longer found where the run looked: fixed, or the text changed. Never changes the exit code. */
  stale: number
}

/** One project's SARIF run: its own delivery and rule metadata. `root`: relative to where run started. */
export interface SarifRun {
  root: string
  delivery: Delivery
  rules: RuleMetadata[]
  complete: boolean
}

/** What SARIF says about a rule: built by `run` from the compiled rules and their cited sections. */
export interface RuleMetadata {
  id: string
  name: string
  description: string | null
  severity: Severity
  /** Where the rule comes from: "local", or the rule repo. */
  source: string
  /** The rule's `context` refs, in order, with each section's text; null when it does not resolve. */
  context: { ref: string; content: string | null }[]
}

/** The ignores are part of the stock a team owes, so the backlog says how many there are. */
function ignoredLine(ignored: readonly unknown[]): string {
  return `ignored: ${plural(ignored.length, "finding")} by rulecast-ignore comments (rulecast run --format json lists them)`
}

/** Fixed legacy violations are worth seeing, and the file only shrinks when someone prunes it. */
function staleLine(options: FormatOptions): string[] {
  const entries = (stale: number) => (stale === 1 ? "1 entry" : `${stale} entries`)
  if (options.baselines !== undefined) {
    return options.baselines.flatMap(({ root, baseline }) =>
      baseline === null || baseline.stale === 0
        ? []
        : [
            `baseline ${baseline.file}: ${entries(baseline.stale)} no longer found (fixed or changed); rulecast baseline --prune in ${root} drops them`,
          ],
    )
  }
  const baseline = options.baseline
  if (baseline === undefined || baseline === null || baseline.stale === 0) return []
  return [
    `baseline: ${entries(baseline.stale)} no longer found (fixed or changed); rulecast baseline --prune drops them`,
  ]
}

/** Names what a staged run left out and the flag that puts it back. */
function skippedLine(skipped: readonly string[]): string {
  const rules = skipped.length === 1 ? "metered rule" : "metered rules"
  return `skipped ${skipped.length} ${rules} (${skipped.join(", ")}): costs money per file. Pass --llm to include ${skipped.length === 1 ? "it" : "them"}.`
}

/** The worst files named before the rest are counted: enough to pick one, not a second listing. */
const TOP_FILES = 10

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`

/** The line above the tail: what the run looked at. */
function checkedLine(checked: NonNullable<FormatOptions["checked"]>): string {
  switch (checked.selection) {
    case "staged":
      return `checked ${plural(checked.files, "staged file")}`
    case "range":
      return `checked ${plural(checked.files, "changed file")}`
    case "all":
      return `checked all ${plural(checked.files, "file")}`
    case "files":
      return `checked ${plural(checked.files, "file")}`
    case "session":
      return "checked the session's edited files"
  }
}

/** Nothing staged is the first thing a new user runs into, and "no findings" there reads as "clean". */
export const NOTHING_STAGED = "nothing staged: 0 files checked (rulecast run --all-files checks everything)"

/** The block of rule and detector problems: not findings, and never counted as warnings. */
function problemsBlock(warnings: readonly string[]): string[] {
  return warnings.length === 0 ? [] : ["rulecast problems:", ...warnings.map((warning) => `  - ${warning}`), ""]
}

/** Configured rules that did not run, by why (#29): what makes "no findings" not mean "clean". */
function disabledBlock(delivery: Delivery): string[] {
  const groups = delivery.disabled ?? []
  return groups.length === 0 ? [] : ["did not run:", ...groups.map((group) => `  - ${disabledText(group)}`), ""]
}

/** The tail's word on rulecast's own state: incomplete when rules did not run, and the problem count. */
function problemsTail(delivery: Delivery): string {
  const groups = delivery.disabled ?? []
  const count = disabledCount(groups)
  const incomplete =
    groups.length === 0
      ? ""
      : count === 0
        ? " · incomplete: no rules ran (see above)"
        : ` · incomplete: ${plural(count, "rule")} did not run (see above)`
  const problems =
    delivery.warnings.length === 0 ? "" : ` · rulecast: ${plural(delivery.warnings.length, "problem")} (see above)`
  return `${incomplete}${problems}`
}

function terminal(delivery: Delivery, options: FormatOptions): string {
  const out: string[] = []
  // --summary: the warnings still matter — a rule that is broken makes the count below wrong — but
  // the list of sites does not, which is the whole reason for the flag.
  if (
    options.checked?.selection === "staged" &&
    options.checked.files === 0 &&
    delivery.warnings.length === 0 &&
    delivery.disabled === undefined
  ) {
    return NOTHING_STAGED
  }
  if (options.findings === false) {
    out.push(...problemsBlock(delivery.warnings), ...disabledBlock(delivery))
    if (options.backlog === true) out.push(renderBacklog(summarise(delivery), { topFiles: TOP_FILES }))
    if (options.backlog === true && (options.ignored ?? []).length > 0) out.push("", ignoredLine(options.ignored!))
    // What was left out and what was looked at are as true of a summary as of the full list.
    const tail = [
      ...staleLine(options),
      ...((options.skipped ?? []).length > 0 ? [skippedLine(options.skipped!)] : []),
      ...(options.checked !== undefined ? [checkedLine(options.checked)] : []),
    ]
    if (tail.length > 0) out.push(...(out.length > 0 ? [""] : []), ...tail)
    return out.join("\n")
  }
  const shown = new Map<string, number>()
  const hidden = new Map<string, Finding[]>()
  for (const finding of delivery.findings) {
    const count = shown.get(finding.rule) ?? 0
    if (count >= options.maxMatchesPerRule) {
      // Appended in place: `rulecast run --all-files` over a whole repository reaches the scale
      // where rebuilding this array per finding is quadratic.
      const rest = hidden.get(finding.rule)
      if (rest === undefined) hidden.set(finding.rule, [finding])
      else rest.push(finding)
      continue
    }
    shown.set(finding.rule, count + 1)
    const repeat = finding.count > 1 ? ` (×${finding.count})` : ""
    out.push(
      `${finding.file}:${finding.line}:${finding.column}  ${finding.severity.padEnd(7)}  ${finding.rule}  ${finding.message.replace(/\s*\n\s*/g, " ")}${repeat}`,
    )
  }
  for (const [rule, rest] of hidden) out.push(`…and ${rest.length} more for ${rule}`)
  if (out.length > 0) out.push("")

  if (delivery.preexistingSummary.length > 0) {
    out.push("backlog in the files checked (not from your change):")
    for (const summary of delivery.preexistingSummary) {
      out.push(`  ${summary.rule} ×${summary.count} in ${summary.file}`)
    }
    // Not when the backlog summary is already about to be printed below it.
    if (options.backlog !== true) out.push("  see all of it: rulecast run --all-files --summary")
  }
  if (delivery.references.length > 0) {
    out.push(`conventions: ${delivery.references.map((reference) => reference.ref).join(", ")}`)
  }
  if (delivery.preexistingSummary.length > 0 || delivery.references.length > 0) out.push("")

  out.push(...problemsBlock(delivery.warnings), ...disabledBlock(delivery))

  for (const notice of delivery.notices ?? []) out.push(notice, "")
  out.push(...staleLine(options))
  if ((options.skipped ?? []).length > 0) out.push(skippedLine(options.skipped!))
  if (options.checked !== undefined) out.push(checkedLine(options.checked))
  const errors = delivery.findings.filter((finding) => finding.severity === "error").length
  const warningsCount = delivery.findings.length - errors
  // Findings and rulecast's own problems are counted apart: one word, two meanings, side by side, is
  // how a reader decides the count above it is wrong.
  const problems = problemsTail(delivery)
  out.push(
    (delivery.findings.length === 0
      ? "no findings"
      : `findings: ${plural(errors, "error")}, ${plural(warningsCount, "warning")}`) + problems,
  )
  // Last, so it is what is left on screen: the count is the thing to act on, and the list above it
  // is a hundred lines of detail nobody reads to the end.
  if (options.backlog === true) out.push("", renderBacklog(summarise(delivery), { topFiles: TOP_FILES, note: false }))
  if (options.backlog === true && (options.ignored ?? []).length > 0) out.push("", ignoredLine(options.ignored!))
  return out.join("\n")
}

/**
 * What `--format json` publishes. Named rather than serialising the whole `Delivery`, which also
 * carries the renderer's bookkeeping — `templates` restates each rule's message, and `omitted` and
 * `overflowPaths` are artefacts of the hook path's character budget that are always empty here,
 * because the CLI runs unbudgeted. Adding a field to `Delivery` should not change this output.
 */
function json(delivery: Delivery, options: FormatOptions): string {
  return JSON.stringify(
    {
      schemaVersion: SCHEMA_VERSION,
      complete: options.complete !== false,
      findings: delivery.findings,
      // In full, by id, when the run asked for them (PipelineOptions.listPreexisting).
      preexisting: delivery.preexisting ?? [],
      // Always, whatever flags were given: a consumer that did not ask for it can ignore a key, and
      // one that wanted it cannot conjure it. This is the number a team tracks over time.
      backlog: summarise(delivery),
      preexistingSummary: delivery.preexistingSummary,
      references: delivery.references,
      touches: delivery.touches,
      warnings: delivery.warnings,
      skipped: options.skipped ?? [],
      checked: options.checked ?? null,
      ignored: options.ignored ?? [],
      notices: delivery.notices ?? [],
      // Additive: what did not run, so a consumer can tell "no findings" from "not checked".
      disabled: (delivery.disabled ?? []).map(({ reason, rules }) => ({ reason, rules })),
      stop: delivery.stop,
      ...(options.baselines === undefined ? { baseline: options.baseline ?? null } : { baselines: options.baselines }),
      ...options.extra,
    },
    null,
    2,
  )
}

/** Where the docs say what the output means; SARIF viewers link the tool's name to it. */
const INFORMATION_URI = "https://syv-ai.github.io/rulecast/"

/** The key a finding's id is published under in `partialFingerprints`, versioned like the id itself. */
const FINGERPRINT_KEY = `rulecastFindingId/v${FINDING_ID_VERSION}`

/** A rule's cited sections as SARIF help: each one's text under its ref, or where to read them. */
function sarifHelp(context: RuleMetadata["context"]): { text: string; markdown: string } | undefined {
  if (context.length === 0) return undefined
  const resolved = context.filter((entry): entry is { ref: string; content: string } => entry.content !== null)
  if (resolved.length === 0) {
    const text = `See ${context.map((entry) => entry.ref).join(", ")}`
    return { text, markdown: text }
  }
  return {
    text: resolved.map((entry) => `${entry.ref}\n\n${entry.content}`).join("\n\n"),
    markdown: resolved.map((entry) => `**${entry.ref}**\n\n${entry.content}`).join("\n\n"),
  }
}

function sarifRule(id: string, metadata: RuleMetadata | undefined) {
  if (metadata === undefined) return { id }
  const help = sarifHelp(metadata.context)
  return {
    id,
    name: metadata.name,
    shortDescription: { text: metadata.name },
    ...(metadata.description === null ? {} : { fullDescription: { text: metadata.description } }),
    ...(help === undefined ? {} : { help }),
    defaultConfiguration: { level: metadata.severity },
    properties: { context: metadata.context.map((entry) => entry.ref), source: metadata.source },
  }
}

/**
 * SARIF 2.1.0, for code scanning. Pre-existing findings are results too, with `baselineState`
 * "unchanged": left out, GitHub would read every one of them as fixed. A finding's id is its
 * `partialFingerprints` entry, so an upload matches the same finding across runs.
 */
function sarif(delivery: Delivery, options: FormatOptions): string {
  const runs = options.runs?.map((run) => sarifRun(run.delivery, run.rules, run.complete, run.root)) ?? [
    sarifRun(delivery, options.rules ?? [], options.complete !== false, null),
  ]
  return JSON.stringify({ $schema: "https://json.schemastore.org/sarif-2.1.0.json", version: "2.1.0", runs }, null, 2)
}

/**
 * One project's run. With several, each names its project root in `automationDetails`, so a viewer
 * that keys runs by tool and category keeps them apart. Locations are relative to where run started.
 */
function sarifRun(delivery: Delivery, ruleMetadata: RuleMetadata[], complete: boolean, root: string | null) {
  const findings = [
    ...delivery.findings.map((finding) => ({ finding, baselineState: "new" })),
    ...(delivery.preexisting ?? []).map((finding) => ({ finding, baselineState: "unchanged" })),
  ]
  const ids = [...new Set(findings.map(({ finding }) => finding.rule))]
  const metadata = new Map(ruleMetadata.map((rule) => [rule.id, rule]))
  const rules = ids.map((id) => sarifRule(id, metadata.get(id)))
  const indexOf = new Map(ids.map((id, index) => [id, index]))
  return {
    tool: { driver: { name: "rulecast", version: VERSION, informationUri: INFORMATION_URI, rules } },
    ...(root === null ? {} : { automationDetails: { id: root === "." ? "rulecast/" : `rulecast/${root}/` } }),
    invocations: [
      {
        executionSuccessful: complete,
        toolExecutionNotifications: delivery.warnings.map((text) => ({ level: "warning", message: { text } })),
      },
    ],
    results: findings.map(({ finding, baselineState }) => ({
      ruleId: finding.rule,
      ruleIndex: indexOf.get(finding.rule),
      level: finding.severity,
      message: { text: finding.message },
      baselineState,
      partialFingerprints: { [FINGERPRINT_KEY]: finding.id },
      ...(finding.count > 1 ? { occurrenceCount: finding.count } : {}),
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: finding.file },
            region: { startLine: finding.line, startColumn: finding.column, endLine: finding.endLine },
          },
        },
      ],
    })),
  }
}

export function formatDelivery(delivery: Delivery, format: CliFormat, options: FormatOptions): string {
  switch (format) {
    case "terminal":
      return terminal(delivery, options)
    case "agent":
      return renderAgentText(delivery, options)
    case "json":
      return json(delivery, options)
    case "sarif":
      return sarif(delivery, options)
  }
}

/**
 * `run`'s exit code (adapters/cli/contract.ts). An incomplete run is 3 even with error findings: a
 * 1 promises every rule ran, and a loop that trusts it would stop checking what never ran.
 */
/** Whether a run fails on a finding: what its exit code and its records (`run --records`) both rest on. */
export const failsRun = (finding: { severity: Severity }): boolean => finding.severity === "error"

export function exitCodeFor(delivery: Delivery, complete: boolean): number {
  if (!complete) return EXIT.incomplete
  return delivery.findings.some(failsRun) ? EXIT.violations : EXIT.clean
}

/**
 * Whether `--quiet` keeps a run silent: it exited 0 with no finding, warning-severity ones included,
 * and nothing to warn about. A commit that passes says nothing; anything else is said in full.
 */
export function quietly(quiet: boolean, code: number, deliveries: readonly Delivery[]): boolean {
  return (
    quiet &&
    code === EXIT.clean &&
    deliveries.every((delivery) => delivery.findings.length === 0 && delivery.warnings.length === 0)
  )
}
