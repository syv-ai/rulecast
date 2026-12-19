import { realpathSync } from "node:fs"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { parseArgs } from "node:util"
import { z } from "zod"

import { ADAPTERS } from "../adapters"
import { REVIEW_SCHEMA_VERSION } from "../adapters/cli/contract"
import { type CompiledProject, compile } from "../core/compile/project"
import type { CompiledRule } from "../core/compile/rule"
import { CONFIG_FILE } from "../core/config/load"
import { AGENT_DIR } from "../core/delivery/persist"
import type { DetectorRegistry } from "../core/detection/registry"
import { errorMessage, parseReported, UsageError } from "../core/errors"
import { checkoutOf, insideWorkTree } from "../core/git"
import { cacheHome, ensureProjectState, projectPath } from "../core/home"
import { configRootsAbove, configRootsBelow, dedupe } from "../core/projects"
import { fetchingRepos } from "../core/repos/provider"
import { docScope } from "../core/review/docs"
import { before, type Effect, effect, HELD_MIN_TURNS, type MetricEvidence } from "../core/review/effects"
import {
  type AdoptedEvent,
  appendReviewEvents,
  type Correction,
  type Cursor,
  correctionInputSchema,
  cursorSchema,
  REVIEW_LOG,
  REVIEW_LOG_VERSION,
  readReviewLog,
  unreviewed,
} from "../core/review/log"
import {
  type BlockedProposal,
  type Existing,
  meetsPromoteThresholds,
  type Proposal,
  proposals,
} from "../core/review/proposals"
import {
  discoverSources,
  discoverTranscripts,
  MINER_BUDGET_CHARS,
  renderSources,
  type Source,
  sizeSources,
  sourceSchema,
} from "../core/review/sources"
import { PROPOSAL_KINDS } from "../core/review/types"
import { agentTurns, derive, roundRate, ruleStats } from "../core/stats/derive"
import { type Evidence, type EvidenceSource, fromSources, localSource, readEvidence } from "../core/stats/sources"
import { plural } from "../core/text"
import { auditedRoots, auditProject } from "./audit"
import type { CliIo } from "./main"
import { hasProject } from "./project"
import { checkRun, parseRunArgs } from "./run"

/**
 * `rulecast review`: the deterministic half of the harness loop (PDCA). Evidence from every source
 * (the local cache and `--from` directories, merged as a G-Set) is read past the review log's
 * watermark, and proposals are derived from it on demand (a CQRS read model, never stored). The
 * developer decides each one; the command writes only the review log, `.rulecast/review.jsonl`, and
 * never a config.
 */

/** One project's part of the report. */
export interface ReviewedProject {
  /** The project root relative to the repository top, as on records (FindingsRecord.p). */
  root: string
  sources: Evidence["sources"]
  /** What is shown for the first time: records and corrections past the watermark, and the agent turns among those records. */
  evidence: { records: number; corrections: number; agentTurns: number }
  proposals: Proposal[]
  /** Promotions only a change elsewhere can unblock: shown for information, never adoptable (D49). */
  blocked: BlockedProposal[]
  adopted: Effect[]
  /** The cursors that mark everything shown for this project as reviewed: what `--done` appends to its log. */
  marks: Record<string, Cursor>
}

/** What `rulecast review --format json` prints, and `--done` and `--sources` read back. */
export interface ReviewDocument {
  schemaVersion: typeof REVIEW_SCHEMA_VERSION
  /**
   * What the skill mines, with something no review has seen: each transcript from `fromLine` (0-based)
   * on, and each memory and doc section that is new. Pointers and sizes; `--sources` prints them.
   */
  sources: Source[]
  /** The cursors that mark those sources reviewed: workspace-wide, so kept in the topmost config's log. */
  sourceMarks: Record<string, Cursor>
  /** The most `chars` one miner gets: past it, the skill mines the sources in batches. */
  sourceBudget: number
  projects: ReviewedProject[]
}

/** The part of a saved report `--done` relies on. */
const doneSchema = z.object({
  schemaVersion: z.literal(REVIEW_SCHEMA_VERSION),
  sourceMarks: z.record(z.string(), cursorSchema),
  projects: z.array(z.object({ root: z.string(), marks: z.record(z.string(), cursorSchema) })),
})

/** The part of a saved report `--sources` relies on. */
const sourcesSchema = z.object({
  schemaVersion: z.literal(REVIEW_SCHEMA_VERSION),
  sources: z.array(sourceSchema),
})

/** The repository's top, real, or `dir` itself outside one: what a project's `p` is relative to. */
const topOf = (dir: string) => checkoutOf(dir)?.top ?? realpathSync(dir)

/**
 * The topmost config in `root`'s repository, wherever review runs from: where the workspace-wide
 * transcript cursors are kept. Outside a repository, `root`.
 */
function topmostConfig(root: string): string {
  const top = topOf(root)
  const inside = configRootsAbove(root).filter((dir) => !path.relative(top, realpathSync(dir)).startsWith(".."))
  return inside.at(-1) ?? root
}

/** The project a `p` names in `root`'s repository; one with no config there is a usage error. */
function projectAt(root: string, p: string, flag: string): string {
  const dir = path.join(topOf(root), p)
  if (!hasProject(dir)) throw new UsageError(`${flag}: no ${CONFIG_FILE} in ${p}`)
  return dir
}

const projectOf = (io: CliIo, dir: string) => projectPath(ensureProjectState(cacheHome(io.env), dir), dir)

/**
 * The project's existing instances of each rule that meets every other promote threshold: the rule
 * run over every file, as `rulecast run <id> --all-files`, its findings counted with the baseline's
 * pre-existing ones. A rule that costs money to run (metered), is proven by another tool, or cannot
 * run here (outside git, or incomplete) is unmeasured, with why, which blocks the promotion as an
 * instance would.
 */
async function existingInstances(
  project: CompiledProject,
  candidates: readonly string[],
  registry: DetectorRegistry,
  io: CliIo,
): Promise<Map<string, Existing>> {
  const existing = new Map<string, Existing>()
  const inGit = candidates.length > 0 && (await insideWorkTree(project.root))
  for (const id of candidates) {
    const rule = project.rules.find((candidate) => candidate.id === id)!
    const unmeasured = unmeasurable(rule, registry, inGit)
    if (unmeasured !== null) {
      existing.set(id, { unmeasured })
      continue
    }
    const run = parseRunArgs([id, "--all-files", "--format", "json"])
    const check = await checkRun({ project, ruleId: id, run, registry, io, committedBaseline: true })
    existing.set(id, check.complete ? (check.result.findings ?? []).length : { unmeasured: "the run did not complete" })
  }
  return existing
}

/** Why a run over every file cannot count `rule`'s existing instances here, or null when it can. */
function unmeasurable(rule: CompiledRule, registry: DetectorRegistry, inGit: boolean): string | null {
  if (rule.detector !== null && registry.get(rule.detector.kind)?.metered === true) return "llm rule"
  if (rule.enforcedBy) return "proven by another tool"
  if (rule.detector === null) return "no detector"
  return inGit ? null : "not in a git work tree"
}

/** One project's report, and what `--adopt` needs to record against it. */
interface ProjectReview {
  dir: string
  project: CompiledProject
  report: ReviewedProject
  evidence: MetricEvidence
}

async function reviewProject(
  dir: string,
  sources: readonly EvidenceSource[],
  registry: DetectorRegistry,
  io: CliIo,
): Promise<ProjectReview> {
  // Audited as `rulecast audit` is, without --ci: recorded external proofs are reused.
  const { project, report: audit } = await auditProject(dir, registry, io.env, {
    metered: false,
    fresh: false,
    strict: false,
  })
  const p = projectOf(io, dir)
  const stateDir = ensureProjectState(cacheHome(io.env), dir)
  const evidence = await readEvidence([localSource(stateDir), ...sources], { project: p })
  const { state, skipped } = await readReviewLog(dir)
  if (skipped > 0)
    io.stderr(`rulecast review: ${skipped} unreadable lines in ${p}/${AGENT_DIR}/${REVIEW_LOG} skipped\n`)
  const fresh = unreviewed(state, evidence, [])

  // Derived over the whole replay, so a finding fixed in a record already reviewed is still fixed;
  // the review window is the lives first reported in a record not yet reviewed.
  const records = evidence.records.map(({ record }) => record)
  const lives = derive(records)
  const firstSeen = new Set(fresh.records.map(({ record }) => `${record.s}\u0000${record.at}`))
  const stats = ruleStats(lives.filter((life) => firstSeen.has(`${life.session}\u0000${life.firstAt}`)))
  const rules = new Map(project.rules.map((rule) => [rule.id, rule]))
  const promotable = stats.filter((stat) => {
    const rule = rules.get(stat.rule)
    return rule !== undefined && meetsPromoteThresholds(rule, stat)
  })
  const existing = await existingInstances(
    project,
    promotable.map((stat) => stat.rule),
    registry,
    io,
  )
  const raised = proposals({ p, project, registry, stats, audit, corrections: fresh.corrections, existing })
  // The developer's declines hide a proposal, blocked or not (D51); they do not fix its problem, so
  // a repair's effect is judged by what the evidence still raises (D50, D53).
  const undeclined = <T extends Proposal>(list: readonly T[]) => list.filter(({ id }) => !state.declined.has(id))
  const stillRaised = new Set(raised.proposed.map(({ id }) => id))
  const metricEvidence: MetricEvidence = { records, lives, corrections: state.corrections }
  return {
    dir,
    project,
    evidence: metricEvidence,
    report: {
      root: p,
      sources: evidence.sources,
      evidence: {
        records: fresh.records.length,
        corrections: fresh.corrections.length,
        agentTurns: agentTurns(fresh.records.map(({ record }) => record)),
      },
      proposals: undeclined(raised.proposed),
      blocked: undeclined(raised.blocked),
      adopted: state.adopted.map((adopted) => effect(adopted, metricEvidence, stillRaised.has(adopted.proposal))),
      marks: fresh.marks,
    },
  }
}

/**
 * Every config of the workspace, compiled: docs are listed for the whole workspace, so what any of
 * its configs owns (a conventions doc, a cited section) is skipped, not only what the audited ones do.
 * The audited projects are reused; the rest are compiled, not audited.
 */
async function workspaceProjects(
  topmost: string,
  audited: readonly ProjectReview[],
  registry: DetectorRegistry,
  io: CliIo,
): Promise<CompiledProject[]> {
  const compiled = new Map(audited.map(({ dir, project }) => [realpathSync(dir), project]))
  for (const dir of dedupe([topmost, ...(await configRootsBelow(topmost))])) {
    if (compiled.has(realpathSync(dir))) continue
    compiled.set(realpathSync(dir), await compile({ root: dir, registry, repos: fetchingRepos(cacheHome(io.env)) }))
  }
  return [...compiled.values()]
}

/** Every project's review, and the workspace's sources past the topmost log's cursors. */
async function review(
  root: string,
  from: readonly string[],
  registry: DetectorRegistry,
  io: CliIo,
): Promise<{ document: ReviewDocument; projects: ProjectReview[] }> {
  const sources = fromSources(from, io.cwd)
  const roots = await auditedRoots(root, io.cwd)
  const projects: ProjectReview[] = []
  for (const dir of roots) projects.push(await reviewProject(dir, sources, registry, io))

  const topmost = topmostConfig(root)
  const { state } = await readReviewLog(topmost)
  // Listed from every project's root too, so a session started in a nested one is found.
  const discovered = await discoverSources({
    top: topmost,
    dirs: dedupe([topmost, ...roots]),
    env: io.env,
    adapters: ADAPTERS,
    docs: docScope(topmost, await workspaceProjects(topmost, projects, registry, io)),
  })
  const fresh = unreviewed(state, { records: [], sources: [] }, discovered)
  return {
    projects,
    document: {
      schemaVersion: REVIEW_SCHEMA_VERSION,
      sources: await sizeSources(fresh.sources, ADAPTERS),
      sourceMarks: fresh.sourceMarks,
      sourceBudget: MINER_BUDGET_CHARS,
      projects: projects.map((project) => project.report),
    },
  }
}

/**
 * The project whose current proposals, blocked ones included, have `id`. An id none has is a usage
 * error: the developer decides only what this review shows.
 */
function proposalById(
  projects: readonly ProjectReview[],
  id: string,
): { project: ProjectReview; proposal: Proposal | BlockedProposal } {
  for (const project of projects) {
    const proposal = [...project.report.proposals, ...project.report.blocked].find((candidate) => candidate.id === id)
    if (proposal !== undefined) return { project, proposal }
  }
  throw new UsageError(`no proposal "${id}" in this review (rulecast review lists them; pass the same --from)`)
}

/** What every event the command appends starts with. */
const event = (at = new Date()): { v: typeof REVIEW_LOG_VERSION; at: string } => ({
  v: REVIEW_LOG_VERSION,
  at: at.toISOString(),
})

/**
 * `--done <report.json>`: one `reviewed` event per log, holding exactly the marks the report showed,
 * except the session running the review, marked to its end: its lines since the report are the review
 * itself, whose mined findings would otherwise come back as evidence (echo suppression).
 */
async function done(root: string, file: string, io: CliIo): Promise<number> {
  let data: unknown
  try {
    data = JSON.parse(await readFile(path.resolve(io.cwd, file), "utf8"))
  } catch (error) {
    throw new UsageError(`--done ${file}: ${errorMessage(error)}`)
  }
  const parsed = parseReported(doneSchema, data)
  if (!parsed.success) throw new UsageError(`--done ${file}: not a rulecast review report (${parsed.message})`)
  // Every project is found before anything is written, so a report from elsewhere writes nothing.
  const writes = parsed.data.projects.map(({ root: p, marks }) => ({ dir: projectAt(root, p, "--done"), marks }))
  const topmost = topmostConfig(root)
  const sourceMarks = { ...parsed.data.sourceMarks }
  const listed = await discoverTranscripts(dedupe([topmost, ...writes.map(({ dir }) => dir)]), io.env, ADAPTERS)
  for (const ref of listed.filter(({ running }) => running)) sourceMarks[ref.id] = ref.lines
  writes.push({ dir: topmost, marks: sourceMarks })
  // By real path: the topmost config is often one of the projects, and its log gets one event.
  const byLog = new Map<string, Record<string, Cursor>>()
  for (const { dir, marks } of writes) byLog.set(realpathSync(dir), { ...byLog.get(realpathSync(dir)), ...marks })
  for (const [dir, keys] of byLog) {
    if (Object.keys(keys).length > 0) await appendReviewEvents(dir, [{ ...event(), ev: "reviewed", keys }])
  }
  io.stdout(`marked what ${file} showed as reviewed\n`)
  return 0
}

/**
 * `--sources <report.json> [--source <id>]…`: the projection of the sources a saved report listed,
 * or of the named ones, as the skill's miner reads it. Ranges and hashes come from the report, so
 * what arrived since it is left for the next review.
 */
async function printSources(root: string, file: string, ids: readonly string[], io: CliIo): Promise<number> {
  let data: unknown
  try {
    data = JSON.parse(await readFile(path.resolve(io.cwd, file), "utf8"))
  } catch (error) {
    throw new UsageError(`--sources ${file}: ${errorMessage(error)}`)
  }
  const parsed = parseReported(sourcesSchema, data)
  if (!parsed.success) throw new UsageError(`--sources ${file}: not a rulecast review report (${parsed.message})`)
  const listed = parsed.data.sources
  const unknown = ids.filter((id) => !listed.some((source) => source.id === id))
  if (unknown.length > 0) throw new UsageError(`--source: ${unknown.join(", ")} not in ${file}`)
  const chosen = ids.length === 0 ? listed : listed.filter((source) => ids.includes(source.id))
  io.stdout(await renderSources(chosen, ADAPTERS, topmostConfig(root)))
  return 0
}

/** `--record-correction '<json>'`: a correction the developer confirmed, in the nearest or the named project's log. */
async function recordCorrection(root: string, json: string, project: string | undefined, io: CliIo): Promise<number> {
  const dir = project === undefined ? root : path.resolve(io.cwd, project)
  if (!hasProject(dir)) throw new UsageError(`--project ${project}: no ${CONFIG_FILE} there`)
  let data: unknown
  try {
    data = JSON.parse(json)
  } catch (error) {
    throw new UsageError(`--record-correction: not JSON (${errorMessage(error)})`)
  }
  const parsed = parseReported(correctionInputSchema, data, "--record-correction")
  if (!parsed.success) throw new UsageError(parsed.message)
  const correction: Correction = { ...event(), ev: "correction", p: projectOf(io, dir), ...parsed.data }
  await appendReviewEvents(dir, [correction])
  io.stdout(`recorded the correction in ${path.join(dir, AGENT_DIR, REVIEW_LOG)}\n`)
  return 0
}

const number = (value: number | null) => (value === null ? "-" : String(roundRate(value)))

function effectText(effect: Effect): string {
  const what = `${effect.kind} ${effect.rule ?? effect.subject}`
  if (effect.held === true && effect.kind === "repair") return `${what}: held (the problem is gone)`
  if (effect.held === null) {
    if (effect.kind === "repair") return `${what}: not yet (the problem persists)`
    return `${what}: not yet (${effect.turns} of ${HELD_MIN_TURNS} agent turns since)`
  }
  const moved = `${effect.metric} ${number(effect.before)} → ${number(effect.now)}`
  return `${what}: ${effect.held ? "held" : "did not hold"} (${moved})`
}

function proposalHead(proposal: Proposal): string {
  const change = proposal.from === null ? "" : ` ${proposal.from} → ${proposal.to}`
  return `  ${proposal.rule ?? proposal.subject}${change}  [${proposal.id}]`
}

function sourcesLine(sources: readonly Source[]): string {
  const transcripts = sources.filter((source) => source.kind === "transcript")
  const turns = transcripts.reduce((sum, source) => sum + source.developerTurns, 0)
  const count = (kind: Source["kind"]) => sources.filter((source) => source.kind === kind).length
  const chars = sources.reduce((sum, source) => sum + source.chars, 0)
  return [
    `${plural(transcripts.length, "transcript")} (${plural(turns, "developer turn")})`,
    plural(count("memory"), "memory", "memories"),
    plural(count("doc"), "doc section"),
    `${Math.ceil(chars / 1000)}k chars`,
  ].join(", ")
}

function terminal(document: ReviewDocument): string {
  const out: string[] = []
  const several = document.projects.length > 1
  for (const project of document.projects) {
    if (several) out.push(`== ${project.root}`, "")
    const { evidence } = project
    const sources = project.sources.map((source) => `${source.label} ${source.records}`).join(", ")
    out.push(
      `not yet reviewed: ${plural(evidence.records, "record")} over ${plural(evidence.agentTurns, "agent turn")}, ${plural(evidence.corrections, "correction")} (${sources})`,
      "",
    )
    for (const kind of PROPOSAL_KINDS) {
      const items = project.proposals.filter((proposal) => proposal.kind === kind)
      if (items.length === 0) continue
      out.push(kind)
      for (const proposal of items) {
        out.push(proposalHead(proposal), `    ${proposal.why}`)
        const shown = Object.entries(proposal.evidence).map(([key, value]) => `${key} ${value}`)
        if (shown.length > 0) out.push(`    ${shown.join(", ")}`)
      }
      out.push("")
    }
    if (project.proposals.length === 0) out.push("nothing to propose", "")
    if (project.blocked.length > 0) {
      out.push(
        "blocked",
        ...project.blocked.flatMap((blocked) => [proposalHead(blocked), `    ${blocked.blockedBy}`]),
        "",
      )
    }
    if (project.adopted.length > 0) {
      out.push("adopted", ...project.adopted.map((adopted) => `  ${effectText(adopted)}  [${adopted.proposal}]`), "")
    }
  }
  if (document.sources.length > 0) out.push(`sources not yet reviewed: ${sourcesLine(document.sources)}`, "")
  if (document.projects.some((project) => project.proposals.length > 0)) {
    out.push("Next: /rulecast:review walks you through these")
  }
  return `${out.join("\n").trimEnd()}\n`
}

/**
 * `rulecast review [--from DIR…] [--format terminal|json]`, and the four ways it records a decision:
 * `--adopt ID`, `--decline ID`, `--record-correction JSON [--project PATH]` and `--done REPORT`.
 * Exit 0 (a report, not a gate); 2 on a usage error.
 */
export async function reviewCommand(
  root: string,
  args: string[],
  registry: DetectorRegistry,
  io: CliIo,
): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      from: { type: "string", multiple: true },
      format: { type: "string" },
      adopt: { type: "string" },
      decline: { type: "string" },
      "record-correction": { type: "string" },
      project: { type: "string" },
      done: { type: "string" },
      sources: { type: "string" },
      source: { type: "string", multiple: true },
    },
  })
  if (positionals.length > 0) throw new UsageError(`unexpected arguments: ${positionals.join(" ")}`)
  const actions = (["adopt", "decline", "record-correction", "done", "sources"] as const).filter(
    (flag) => values[flag] !== undefined,
  )
  if (actions.length > 1) throw new UsageError(`--${actions.join(" and --")} cannot be combined`)
  const action = actions[0]
  if (values.project !== undefined && action !== "record-correction") {
    throw new UsageError("--project goes with --record-correction")
  }
  if (values.source !== undefined && action !== "sources") throw new UsageError("--source goes with --sources")
  if (values.format !== undefined && action !== undefined)
    throw new UsageError(`--format does not apply to --${action}`)
  if (values.from !== undefined && (action === "record-correction" || action === "done" || action === "sources")) {
    throw new UsageError(`--from does not apply to --${action}`)
  }
  const format = values.format ?? "terminal"
  if (format !== "terminal" && format !== "json")
    throw new UsageError(`unknown format "${format}" (use terminal or json)`)
  if (!hasProject(root)) throw new Error(`no ${CONFIG_FILE} in ${io.cwd} or its parents`)

  if (action === "done") return done(root, values.done!, io)
  if (action === "sources") return printSources(root, values.sources!, values.source ?? [], io)
  if (action === "record-correction") return recordCorrection(root, values["record-correction"]!, values.project, io)

  const { document, projects } = await review(root, values.from ?? [], registry, io)
  if (action === "adopt") {
    const { project, proposal } = proposalById(projects, values.adopt!)
    // A blocked promotion can be declined, never adopted: what blocks it must change first (D51).
    if ("blockedBy" in proposal) {
      throw new UsageError(`${proposal.id} is blocked: ${proposal.blockedBy} (it is proposed once nothing blocks it)`)
    }
    const at = new Date()
    const metric = proposal.expected?.metric ?? null
    const adopted: AdoptedEvent = {
      ...event(at),
      ev: "adopted",
      proposal: proposal.id,
      kind: proposal.kind,
      rule: proposal.rule,
      subject: proposal.subject,
      metric,
      before: metric === null ? null : before(project.evidence, metric, proposal.rule, at),
      expected: proposal.expected?.direction ?? null,
    }
    await appendReviewEvents(project.dir, [adopted])
    const measured = metric === null ? "" : `; ${metric} before: ${number(adopted.before)}`
    io.stdout(`adopted ${proposal.id} (${proposal.kind} ${proposal.rule ?? proposal.subject})${measured}\n`)
    return 0
  }
  if (action === "decline") {
    const { project, proposal } = proposalById(projects, values.decline!)
    await appendReviewEvents(project.dir, [{ ...event(), ev: "declined", proposal: proposal.id }])
    io.stdout(`declined ${proposal.id} (${proposal.kind} ${proposal.rule ?? proposal.subject})\n`)
    return 0
  }
  io.stdout(format === "json" ? `${JSON.stringify(document, null, 2)}\n` : terminal(document))
  return 0
}
