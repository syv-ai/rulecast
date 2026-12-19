import { existsSync, realpathSync } from "node:fs"
import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { parseArgs } from "node:util"

import { STATS_SCHEMA_VERSION } from "../adapters/cli/contract"
import { MECHANICAL_LAYERS } from "../core/compile/layer"
import { compile, diagnosticText } from "../core/compile/project"
import { CONFIG_FILE } from "../core/config/load"
import type { DetectorRegistry } from "../core/detection/registry"
import { isDelivering } from "../core/detection/select"
import { UsageError } from "../core/errors"
import { checkoutOf, git, repositoryTop } from "../core/git"
import { CHECKOUT_FILE, cacheHome, projectPath, projectStateDir } from "../core/home"
import { cachedRepos } from "../core/repos/provider"
import { correctionsIn } from "../core/review/effects"
import { type Correction, readReviewLog } from "../core/review/log"
import {
  agentTurns,
  derive,
  type EffectiveFalsePositives,
  effectiveFalsePositiveShare,
  type FindingLife,
  isAgentTurn,
  isRun,
  NOISE_BUDGET,
  NOISE_MIN_FIRED,
  type RuleStats,
  roundRate,
  ruleStats,
} from "../core/stats/derive"
import {
  type InjectedRecord,
  type InjectedStats,
  injectedStats,
  PER_TURN_FLAG_TOKENS,
  readInjected,
  SINGLE_FLAG_TOKENS,
} from "../core/stats/injected"
import { type FindingsRecord, readFindingsLog, readWeeklyRollup } from "../core/stats/log"
import { ruleRuns, type StopBlocks, stopBlocks } from "../core/stats/runs"
import {
  type EvidenceSource,
  fromSources,
  localSource,
  mergeRecords,
  readEvidence,
  type SourcedRecord,
  sessionPartition,
} from "../core/stats/sources"
import {
  RECUR_MIN_SESSIONS,
  TREND_MIN_FIRED,
  TREND_MIN_RUNS,
  WEEKLY_KEEP_WEEKS,
  type WeeklyTrend,
  type WeekRow,
  weeklyTrend,
  weekOf,
  weekRows,
} from "../core/stats/weekly"
import { plural } from "../core/text"
import type { CliIo } from "./main"
import { hasProject } from "./project"

/** What `rulecast stats --format json` prints (agents/reference/stats.md). */
export interface StatsDocument {
  schemaVersion: typeof STATS_SCHEMA_VERSION
  window: {
    since: string | null
    firstRecord: string | null
    lastRecord: string | null
    /** The log was rotated and reaches back no further than `since`: older findings may be missing. */
    truncated: boolean
  }
  sessions: number
  /**
   * Corrections the developer confirmed in a review (the review log), by the turn they corrected and
   * made in one of the window's agent sessions, per agent turn: the outer measure, which the harness
   * loop drives down. Null with no agent turn.
   */
  correctionsPerTurn: number | null
  /** The agents' findings nobody acted on or wanted silenced, over every rule; null with none. */
  effectiveFalsePositiveRate: number | null
  /** How many rules the config still delivers are over the noise budget. */
  overBudget: number
  /**
   * Of the corrections that made a rule or were declined, the share that made a mechanical rule
   * (structure, external, detector): how much of what the developer teaches the harness holds
   * without a model or a reader. Null with none.
   */
  graduationRate: number | null
  rules: RuleStats[]
  /**
   * Enabled detector rules in the current config with no finding in the window. Left out, with
   * `unknownRules`, when part of the config did not compile: its rules would read as removed.
   */
  neverFired?: string[]
  /** Of `neverFired`, the rules no check ran at all: no file the agents changed matched them. */
  neverRan?: string[]
  /** Per enabled detector rule, the edit checks and stops in the window that ran it on a file. */
  runs?: Record<string, number>
  /** Per rule that blocked a stop in the window, its block rate by the number of files it judged there. */
  stopBlocks?: StopBlocks[]
  /** Rules in the window that are no longer in the config. */
  unknownRules?: string[]
  /** What did not compile (a rule repo not fetched, a bad rule); present only when anything did not. */
  notCompiled?: string[]
  /**
   * Per rule that fired, its findings per 100 checks by week (core/stats/weekly.ts), from the log and,
   * when this config keeps one, the weekly summary. `summary`: whether this config keeps one.
   */
  weekly: WeeklyTrend & { summary: "on" | "off" }
  /** Lines of the log or the weekly summary that could not be read; present only when there were any. */
  skippedLines?: number
  /**
   * With `--worktrees`: the checkouts of the repository whose logs were read, by directory name,
   * with the path of this project in each and whether the checkout still exists.
   */
  checkouts?: { name: string; root: string; exists: boolean; records: number }[]
  /**
   * What reached the agents in the window (core/stats/injected.ts), as ≈ tokens (chars ÷ 4); present
   * only when anything did.
   */
  injected?: InjectedStats
}

/** One checkout's log and weekly summary, ready to merge with others'. */
interface Loaded {
  records: FindingsRecord[]
  /** The records the weekly summary does not count already (see the comment where they are chosen). */
  uncounted: FindingsRecord[]
  /** The weekly summary's rows. */
  rolledUp: WeekRow[]
  skipped: number
  rotated: boolean
  rolledUpTo: string | null
  /** What reached the model, sessions tagged as `records` are. */
  injected: InjectedRecord[]
}

/**
 * A project's log and weekly rows. `tag` marks its session ids, so one session's findings in two
 * checkouts, which can share a path and an id, stay two lives (`--worktrees`).
 */
async function loadLog(stateDir: string, tag: string | null): Promise<Loaded> {
  const log = await readFindingsLog(stateDir)
  const rollup = await readWeeklyRollup(stateDir)
  const injected = await readInjected(stateDir)
  const records =
    tag === null ? log.records : log.records.map((record) => ({ ...record, s: `${record.s}\u0000${tag}` }))
  // A log file is counted from the summary or from the log, whole, never both: `findings.1.jsonl` is
  // in the summary only after a rotation that summarised it and then did not rename (a crash).
  const uncounted =
    log.rotatedFingerprint !== null && rollup.logs.has(log.rotatedFingerprint)
      ? records.slice(log.rotatedRecords)
      : records
  return {
    records,
    uncounted,
    rolledUp: rollup.rows,
    skipped: log.skipped + rollup.skipped + injected.skipped,
    rotated: log.rotated,
    rolledUpTo: rollup.rolledUpTo,
    injected:
      tag === null ? injected.records : injected.records.map((record) => ({ ...record, s: `${record.s}\u0000${tag}` })),
  }
}

/** `*` and `?` over a checkout's directory name. */
function globMatcher(globs: readonly string[]): (name: string) => boolean {
  const patterns = globs.map(
    (glob) =>
      new RegExp(
        `^${glob
          .split("")
          .map((char) => (char === "*" ? ".*" : char === "?" ? "." : char.replace(/[.+^${}()|[\]\\]/g, "\\$&")))
          .join("")}$`,
      ),
  )
  return (name) => patterns.some((pattern) => pattern.test(name))
}

/**
 * This project in every checkout of its repository whose directory name matches `globs`: the
 * checkouts `git worktree list` names, and those removed since whose log is still in the cache.
 * A removed one counts only when its cache directory recorded this repository's git directory
 * (core/home.ts), wherever the checkout was. Sorted by name.
 */
async function checkoutProjects(
  root: string,
  home: string,
  globs: readonly string[],
): Promise<{ name: string; root: string; exists: boolean; stateDir: string | null }[]> {
  const real = (dir: string) => {
    try {
      return realpathSync(dir)
    } catch {
      return path.resolve(dir)
    }
  }
  const here = checkoutOf(root)
  const top = here?.top ?? real(await repositoryTop(root))
  const inside = path.relative(top, real(root))
  const listed = await git(root, ["worktree", "list", "--porcelain"])
  const live = listed.ok
    ? listed.stdout
        .split("\n")
        .filter((line) => line.startsWith("worktree "))
        .map((line) => real(line.slice("worktree ".length)))
    : [top]
  const checkouts = new Map<string, { exists: boolean; stateDir: string | null }>()
  for (const tree of live) {
    const project = path.join(tree, inside)
    // A live checkout whose branch lacks this project has no log to read.
    checkouts.set(tree, { exists: true, stateDir: existsSync(project) ? projectStateDir(home, project) : null })
  }
  if (here !== null) {
    const projects = path.join(home, "projects")
    for (const dir of await readdir(projects).catch(() => [] as string[])) {
      const recorded = await readFile(path.join(projects, dir, CHECKOUT_FILE), "utf8").catch(() => null)
      const project = await readFile(path.join(projects, dir, "root"), "utf8").catch(() => null)
      if (recorded === null || project === null) continue
      const [commonDir, tree] = recorded.split("\n")
      if (commonDir !== here.commonDir || tree === undefined || tree === "" || checkouts.has(tree)) continue
      if (path.relative(tree, project.trim()) !== inside) continue
      checkouts.set(tree, { exists: false, stateDir: path.join(projects, dir) })
    }
  }
  const matches = globMatcher(globs)
  return [...checkouts]
    .map(([tree, found]) => ({ name: path.basename(tree), root: path.join(tree, inside), ...found }))
    .filter((checkout) => matches(checkout.name))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/**
 * With `--worktrees`: each recurring file's checkouts (AKA lead, 0.19.0). Counted as the file's
 * sessions are (weekly.ts `weekRows`): the lives of the rule on the file first reported in the
 * trend's weeks, each named by the checkout its session was tagged with. From the logs, not the
 * weekly summary, which keeps counts and no checkouts, so the list can leave out one whose findings
 * were rotated into the summary.
 */
function withCheckouts(trend: WeeklyTrend, lives: readonly FindingLife[] | null): WeeklyTrend {
  if (lives === null || trend.from === null) return trend
  const fromWeek = weekOf(trend.from)
  const where = new Map<string, Set<string>>()
  for (const life of lives) {
    const checkout = life.session.split("\u0000")[1]
    if (checkout === undefined || weekOf(life.firstAt) < fromWeek) continue
    const key = `${life.rule}\u0000${life.file}`
    const names = where.get(key) ?? new Set<string>()
    where.set(key, names)
    names.add(checkout)
  }
  return {
    ...trend,
    rules: trend.rules.map((rule) => ({
      ...rule,
      recurringFiles: rule.recurringFiles.map((entry) => ({
        ...entry,
        checkouts: [...(where.get(`${rule.rule}\u0000${entry.file}`) ?? [])].sort(),
      })),
    })),
  }
}

const UNITS: Record<string, number> = { d: 24 * 60 * 60 * 1000, h: 60 * 60 * 1000 }

const DATE = /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/

/**
 * `30d`, `12h`, or an ISO date. A date alone is midnight UTC; a time must carry its offset (`Z` or
 * `+02:00`), since one without is the local time to `Date` and a date alone is not.
 */
export function parseSince(value: string, now: Date): Date {
  const relative = /^(\d+)([dh])$/.exec(value)
  if (relative !== null) return new Date(now.getTime() - Number(relative[1]) * UNITS[relative[2]!]!)
  const parts = DATE.exec(value)
  const date = parts === null ? null : new Date(value)
  // `Date` rolls 2026-02-30 over into March: the day must come back as written.
  const day = parts === null ? null : new Date(Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3])))
  if (
    date === null ||
    day === null ||
    Number.isNaN(date.getTime()) ||
    day.toISOString().slice(0, 10) !== value.slice(0, 10)
  ) {
    throw new UsageError(
      `--since "${value}" is not a duration or a date (use 30d, 12h, 2026-09-01 or 2026-09-01T10:00Z)`,
    )
  }
  return date
}

/** A session's own id, without the checkout `--worktrees` marked it with. */
const untagged = (session: string) => session.split("\u0000")[0]!

/**
 * The local logs' records with the `--from` records merged in (`mergeRecords`, the G-Set), so a
 * record collected twice counts once: by its own identity, without the checkout tag `--worktrees`
 * gives a local session. `--from` records are not tagged; they show under the project. `fresh`: the
 * merged-in records the local logs lack, which no weekly summary counts.
 */
async function mergeFrom(
  loaded: readonly Loaded[],
  sources: readonly EvidenceSource[],
  project: string,
): Promise<{ records: FindingsRecord[]; fresh: FindingsRecord[]; skipped: number }> {
  const evidence = await readEvidence(sources, { project })
  const local = new Map<SourcedRecord, FindingsRecord>()
  const lists = loaded.map((one) =>
    one.records.map((tagged) => {
      const record = { ...tagged, s: untagged(tagged.s) }
      const item = { record, partition: sessionPartition(record, project) }
      local.set(item, tagged)
      return item
    }),
  )
  const merged = mergeRecords([...lists, evidence.records])
  return {
    records: merged.map((item) => local.get(item) ?? item.record),
    fresh: merged.filter((item) => !local.has(item)).map((item) => item.record),
    skipped: evidence.sources.reduce((sum, source) => sum + source.skipped, 0),
  }
}

const percent = (rate: number) => `${Math.round(rate * 100)}%`

/** What the three numbers are made of, for the terminal to show beside them. */
interface HarnessCounts {
  /** Corrections whose corrected turn is in the window, made in one of its agent sessions. */
  corrections: number
  /** Of those, the ones that made a rule or were declined, and the ones that made a mechanical rule. */
  decided: number
  graduated: number
  turns: number
  efp: EffectiveFalsePositives
  /** The rules over the noise budget that the config delivers now: the count and the list. */
  overBudget: string[]
}

/**
 * The harness loop's three numbers (PDCA's Check): corrections per agent turn (the outer measure),
 * effective false positives (the noise, Tricorder's) and the graduation rate (the strength). The
 * corrections come from the review log and count in the window by `turnAt`, when the corrected turn
 * happened, not when a review recorded them; per turn, only those made in the window's agent
 * sessions (`correctionsIn`), so numerator and denominator are one sample. `windowed`: with their
 * own session ids, not `--worktrees`' tagged ones. `delivering`: the rules the config delivers.
 */
function harnessCounts(
  windowed: readonly FindingsRecord[],
  rules: readonly RuleStats[],
  corrections: readonly Correction[],
  from: string | undefined,
  delivering: ReadonlySet<string>,
): HarnessCounts {
  const corrected = corrections.filter((correction) => from === undefined || correction.turnAt >= from)
  const decided = corrected.filter((correction) => correction.outcome !== "existing")
  const efp = { count: 0, fired: 0 }
  for (const rule of rules) {
    efp.count += rule.effectiveFalsePositives.count
    efp.fired += rule.effectiveFalsePositives.fired
  }
  return {
    corrections: correctionsIn(windowed, corrected).length,
    decided: decided.length,
    graduated: decided.filter(
      (correction) => correction.outcome === "rule" && MECHANICAL_LAYERS.includes(correction.layer),
    ).length,
    turns: agentTurns(windowed),
    efp,
    overBudget: rules.filter((rule) => rule.overBudget && delivering.has(rule.rule)).map((rule) => rule.rule),
  }
}

function harnessNumbers(
  counts: HarnessCounts,
): Pick<StatsDocument, "correctionsPerTurn" | "effectiveFalsePositiveRate" | "overBudget" | "graduationRate"> {
  return {
    correctionsPerTurn: counts.turns === 0 ? null : roundRate(counts.corrections / counts.turns),
    effectiveFalsePositiveRate: counts.efp.fired === 0 ? null : roundRate(effectiveFalsePositiveShare(counts.efp)),
    overBudget: counts.overBudget.length,
    graduationRate: counts.decided === 0 ? null : roundRate(counts.graduated / counts.decided),
  }
}

/** The three numbers, leading the terminal report. */
function harnessLines(document: StatsDocument, counts: HarnessCounts): string[] {
  const perTurn =
    document.correctionsPerTurn === null
      ? "- (no agent turns)"
      : `${document.correctionsPerTurn} (${counts.corrections} in ${plural(counts.turns, "turn")})`
  const over =
    counts.overBudget.length === 0 ? "" : `; ${plural(counts.overBudget.length, "rule")} over the noise budget`
  const noise =
    document.effectiveFalsePositiveRate === null
      ? "- (no agent findings)"
      : `${percent(document.effectiveFalsePositiveRate)} (${counts.efp.count} of ${counts.efp.fired} agent findings)${over}`
  const graduation =
    document.graduationRate === null
      ? "- (no correction made a rule or was declined)"
      : `${percent(document.graduationRate)} (${counts.graduated} of ${plural(counts.decided, "correction")} made a ${MECHANICAL_LAYERS.slice(0, -1).join(", ")} or ${MECHANICAL_LAYERS.at(-1)} rule)`
  return [
    `corrections per agent turn: ${perTurn}`,
    `effective false positives: ${noise}`,
    `graduation rate: ${graduation}`,
    "",
  ]
}

const COLUMNS: [header: string, value: (rule: RuleStats) => string][] = [
  ["fired", (rule) => String(rule.fired)],
  ["blocked", (rule) => String(rule.blocked)],
  ["refused", (rule) => String(rule.refused)],
  ["fixed", (rule) => String(rule.fixed)],
  ["ignored", (rule) => String(rule.ignored)],
  ["suppressed", (rule) => String(rule.suppressed)],
  ["prevented", (rule) => String(rule.prevented)],
  ["open", (rule) => String(rule.open)],
  ["repeated", (rule) => String(rule.repeated)],
  ["turns to fix", (rule) => (rule.medianTurnsToFix === null ? "-" : String(rule.medianTurnsToFix))],
  ["efp", (rule) => percent(rule.effectiveFalsePositiveRate)],
]

/** Weeks shown in the text output; the JSON has them all. */
const SHOWN_WEEKS = 8
/** Recurring files shown per rule in the text output. */
const SHOWN_FILES = 3

/** The weekly section: only once the trend spans two weeks, since one week is no trend. */
/** `several`: the run read more than one checkout's log (`--worktrees`). */
function weeklyLines(weekly: StatsDocument["weekly"], several: boolean): string[] {
  const spans = weekly.rules[0]?.weeks.length ?? 0
  if (spans < 2) return []
  const out: string[] = []
  const enough = weekly.rules.filter((rule) => rule.enoughFindings)
  if (enough.length > 0) {
    const weeks = enough[0]!.weeks.slice(-SHOWN_WEEKS)
    const labels = weeks.map((week) => `${week.week.slice(5)}${week.partial ? "*" : ""}`)
    const width = Math.max(4, ...enough.map((rule) => rule.rule.length))
    out.push(
      `findings per 100 checks that ran the rule, by week (from Monday, UTC; * partial; - fewer than ${TREND_MIN_RUNS} checks):`,
      `  ${["rule".padEnd(width), ...labels].join("  ")}`,
    )
    for (const rule of enough) {
      const rates = rule.weeks
        .slice(-SHOWN_WEEKS)
        .map((week, index) =>
          (week.firedPer100Runs === null ? "-" : String(week.firedPer100Runs)).padStart(labels[index]!.length),
        )
      out.push(`  ${[rule.rule.padEnd(width), ...rates].join("  ")}`)
    }
  }
  const few = weekly.rules.filter((rule) => !rule.enoughFindings)
  if (few.length > 0)
    out.push(`too few findings for a trend (under ${TREND_MIN_FIRED}): ${few.map((rule) => rule.rule).join(", ")}`)
  const recurring = weekly.rules.filter((rule) => rule.recurringFileCount > 0)
  if (recurring.length > 0) {
    out.push(`fired in the same file in ${RECUR_MIN_SESSIONS} or more sessions:`)
    for (const rule of recurring) {
      const files = rule.recurringFiles.slice(0, SHOWN_FILES).map(({ file, sessions, checkouts }) =>
        // Which checkouts, only when there are several to tell apart (`--worktrees`).
        several && checkouts !== undefined && checkouts.length > 0
          ? `${file} (${plural(sessions, "session")}; in ${checkouts.join(", ")})`
          : `${file} (${plural(sessions, "session")})`,
      )
      const more = rule.recurringFileCount - files.length
      out.push(`  ${rule.rule}: ${files.join(", ")}${more > 0 ? `, and ${more} more` : ""}`)
    }
  }
  if (weekly.summary === "off" && weekly.rolledUpTo !== null) {
    out.push(
      `the weekly summary is off: weeks up to ${weekly.rolledUpTo.slice(0, 10)} come from the summary written while it was on, later ones from the log`,
    )
  } else if (weekly.summary === "off" && weekly.from !== null) {
    out.push(
      `the weekly summary is off: the trend covers only the log, from ${weekly.from.slice(0, 10)}. stats.weekly_summary: true in ${CONFIG_FILE} keeps ${WEEKLY_KEEP_WEEKS} weeks`,
    )
  }
  out.push("")
  return out
}

/** How many of the most costly doc sections and sessions the terminal names. */
const INJECTED_SHOWN = 5

const count = (value: number) => value.toLocaleString("en-US")

/** The injected section: what reached the agents, and what to look at. */
function injectedLines(injected: InjectedStats): string[] {
  const out = ["injected into the agents (≈ tokens, chars ÷ 4):"]
  const again = injected.again > 0 ? `; ${count(injected.again)} of it re-delivered after a compact` : ""
  out.push(
    `  ${count(injected.tokens)} over ${count(injected.events)} ${injected.events === 1 ? "answer" : "answers"}${again}`,
  )
  const events = Object.entries(injected.byEvent)
    .sort((a, b) => b[1] - a[1])
    .map(([ev, tokens]) => `${ev} ${count(tokens)}`)
  out.push(`  by event: ${events.join(" · ")}`)
  for (const one of injected.sessions.slice(0, INJECTED_SHOWN)) {
    const heavy = injected.heavySessions.includes(one.session) ? `  (over ${count(PER_TURN_FLAG_TOKENS)} a turn)` : ""
    const rate = one.perTurn === null ? "no stop recorded" : `${count(one.perTurn)} a turn`
    out.push(
      `  session ${one.session}: ${count(one.tokens)} over ${count(one.turns)} ${one.turns === 1 ? "turn" : "turns"}, ${rate}${heavy}`,
    )
  }
  if (injected.large.length > 0) {
    const largest = injected.large[0]!
    const where = largest.doc === undefined ? largest.ev : `${largest.ev}, ${largest.doc}`
    out.push(
      `  ${injected.large.length} single ${injected.large.length === 1 ? "answer" : "answers"} over ${count(SINGLE_FLAG_TOKENS)} (largest ${count(largest.tokens)}: ${where})`,
    )
  }
  if (injected.docs.length > 0) {
    out.push("  doc sections by cost:")
    for (const doc of injected.docs.slice(0, INJECTED_SHOWN)) {
      const rules = doc.rules.length === 0 ? "" : ` (${doc.rules.join(", ")})`
      out.push(
        `    ${doc.ref}: ${count(doc.tokens)} over ${count(doc.deliveries)} ${doc.deliveries === 1 ? "delivery" : "deliveries"}${rules}`,
      )
    }
  }
  return out
}

function terminal(document: StatsDocument, counts: HarnessCounts): string {
  const out: string[] = []
  const since = document.window.since ?? document.window.firstRecord
  const sessions = plural(document.sessions, "session")
  if (document.checkouts !== undefined) {
    const named = document.checkouts.map(
      (checkout) =>
        `${checkout.name}${checkout.exists ? "" : " (removed)"}${checkout.records === 0 ? " (nothing logged)" : ""}`,
    )
    out.push(`${plural(document.checkouts.length, "checkout")}: ${named.join(", ")}`)
  }
  // Only a weekly summary: the log itself holds nothing yet.
  out.push(since === null ? `${sessions} in the log` : `${sessions} since ${since}`, "")
  out.push(...harnessLines(document, counts))
  if (document.rules.length > 0) {
    const width = Math.max(4, ...document.rules.map((rule) => rule.rule.length))
    // Each column as wide as its header or its widest value, right-aligned.
    const widths = COLUMNS.map(([header, value]) =>
      Math.max(header.length, ...document.rules.map((rule) => value(rule).length)),
    )
    out.push(["rule".padEnd(width), ...COLUMNS.map(([header], index) => header.padStart(widths[index]!))].join("  "))
    for (const rule of document.rules) {
      out.push(
        [rule.rule.padEnd(width), ...COLUMNS.map(([, value], index) => value(rule).padStart(widths[index]!))].join(
          "  ",
        ),
      )
    }
    out.push("")
  } else out.push("no findings in this window", "")
  const noisy = document.rules.filter((rule) => rule.noisy.length > 0)
  if (noisy.length > 0) {
    out.push("noisy:")
    for (const rule of noisy) {
      const reasons = rule.noisy.map((reason) =>
        reason === "repeats"
          ? `${percent(rule.repeatRate)} repeated`
          : `${percent(rule.suppressionRate)} ${rule.suppressAttempted > 0 ? "suppressed or ignores tried" : "suppressed"}`,
      )
      out.push(`  ${rule.rule}: ${reasons.join(", ")}`)
    }
    out.push("")
  }
  // Removed ones stay under "no longer configured"; disabled ones and candidates deliver nothing.
  const over = document.rules.filter((rule) => counts.overBudget.includes(rule.rule))
  if (over.length > 0) {
    out.push(
      `over noise budget (effective false positives: agent findings left in place or silenced, above ${percent(NOISE_BUDGET)} once a rule fired ${NOISE_MIN_FIRED} times):`,
    )
    for (const rule of over) out.push(`  ${rule.rule}: efp ${percent(rule.effectiveFalsePositiveRate)}`)
    out.push("")
  }
  if (document.stopBlocks !== undefined && document.stopBlocks.length > 0) {
    out.push("blocks at stops, by the files a rule checked there:")
    const width = Math.max(...document.stopBlocks.map((entry) => entry.rule.length))
    for (const entry of document.stopBlocks) {
      const buckets = entry.byFiles.map(
        ({ files, stops, blocked }) =>
          `${files} ${files === "1" ? "file" : "files"}: ${stops === 0 ? "-" : `${blocked} of ${stops}`}`,
      )
      out.push(`  ${entry.rule.padEnd(width)}  ${buckets.join("  ·  ")}`)
    }
    out.push("")
  }
  // Several only when more than one checkout's log had anything in it.
  out.push(...weeklyLines(document.weekly, (document.checkouts ?? []).filter((one) => one.records > 0).length > 1))
  if (document.neverFired !== undefined && document.runs !== undefined) {
    const runs = document.runs
    const ran = document.neverFired.filter((rule) => (runs[rule] ?? 0) > 0)
    if (ran.length > 0) {
      const counted = ran.map((rule) => `${rule} (${plural(runs[rule]!, "check")})`)
      out.push(`ran but never fired: ${counted.join(", ")}`, "")
    }
  }
  if (document.neverRan !== undefined && document.neverRan.length > 0)
    out.push(`never ran (no file the agents changed matched): ${document.neverRan.join(", ")}`, "")
  if (document.unknownRules !== undefined && document.unknownRules.length > 0)
    out.push(`no longer configured: ${document.unknownRules.join(", ")}`, "")
  if (document.notCompiled !== undefined)
    out.push("some rules did not compile (see above), so unused and removed rules are not listed", "")
  if (document.injected !== undefined) out.push(...injectedLines(document.injected), "")
  if (document.window.truncated) out.push("the log was rotated: findings older than its first record are gone", "")
  if (document.skippedLines !== undefined)
    out.push(
      `${plural(document.skippedLines, "unreadable line")} in the log ${document.skippedLines === 1 ? "was" : "were"} skipped`,
      "",
    )
  return `${out.join("\n").trimEnd()}\n`
}

/**
 * `rulecast stats [--since 30d] [--format terminal|json]`: per rule, what became of the findings
 * agent hooks reported — fixed, ignored at a stop, suppressed, prevented — read from the project's findings log
 * (core/stats/log.ts). Read-only: it never fetches a rule repo and never exits 1.
 */
export async function statsCommand(
  root: string,
  args: string[],
  registry: DetectorRegistry,
  io: CliIo,
): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      since: { type: "string" },
      format: { type: "string", default: "terminal" },
      worktrees: { type: "string", multiple: true },
      from: { type: "string", multiple: true },
    },
  })
  if (positionals.length > 0) throw new UsageError(`unexpected arguments: ${positionals.join(" ")}`)
  if (values.format !== "terminal" && values.format !== "json") {
    throw new UsageError(`unknown format "${values.format}" (use terminal or json)`)
  }
  const since = values.since === undefined ? null : parseSince(values.since, new Date())
  if (!hasProject(root)) throw new Error(`no ${CONFIG_FILE} in ${io.cwd} or its parents`)
  const extra = fromSources(values.from ?? [], io.cwd)
  const home = cacheHome(io.env)
  const globs = values.worktrees ?? null
  const checkouts = globs === null ? null : await checkoutProjects(root, home, globs)
  if (checkouts !== null && checkouts.length === 0) {
    throw new UsageError(`no checkout of this repository matches ${globs!.join(", ")} (git worktree list names them)`)
  }
  const stateDir = projectStateDir(home, root)
  const loaded: (Loaded & { checkout: NonNullable<typeof checkouts>[number] | null })[] = []
  if (checkouts === null) loaded.push({ ...(await loadLog(stateDir, null)), checkout: null })
  else {
    for (const checkout of checkouts) {
      const log =
        checkout.stateDir === null
          ? { records: [], uncounted: [], rolledUp: [], skipped: 0, rotated: false, rolledUpTo: null, injected: [] }
          : await loadLog(checkout.stateDir, checkout.name)
      loaded.push({ ...log, checkout })
    }
  }
  // Without --from, the local logs as they are; a --from naming a local log's own directory reads nothing twice.
  const localKeys = new Set(
    (checkouts === null ? [stateDir] : checkouts.flatMap((checkout) => checkout.stateDir ?? [])).map(
      (dir) => localSource(dir).key,
    ),
  )
  const merged =
    extra.length === 0
      ? null
      : await mergeFrom(
          loaded,
          extra.filter((source) => !localKeys.has(source.key)),
          projectPath(stateDir, root),
        )
  const records = merged?.records ?? loaded.flatMap((one) => one.records)
  const sessionOf = (record: FindingsRecord) => untagged(record.s)
  // The log's weekly rows, counted over every checkout at once: lives are told apart by the tagged
  // ids, sessions are counted on the real ones, so one session in three checkouts is one session.
  // The summaries' rows hold counts, not session ids, so they are added as they are: in the weeks a
  // summary covers, a session that ran in two checkouts counts twice.
  const uncounted = [...loaded.flatMap((one) => one.uncounted), ...(merged?.fresh ?? [])]
  // With their checkout tags, which `withCheckouts` reads, and without, which the rows count.
  const uncountedLives = derive(uncounted)
  const live = weekRows(
    uncounted.map((record) => ({ ...record, s: sessionOf(record) })),
    uncountedLives.map((life) => ({ ...life, session: untagged(life.session) })),
  )
  const rows = [...loaded.flatMap((one) => one.rolledUp), ...live]
  const skipped = loaded.reduce((sum, one) => sum + one.skipped, merged?.skipped ?? 0)
  const rotated = loaded.some((one) => one.rotated)
  const rolledUpTo = loaded.reduce<string | null>(
    (latest, one) =>
      one.rolledUpTo !== null && (latest === null || one.rolledUpTo > latest) ? one.rolledUpTo : latest,
    null,
  )
  const windowFrom = since?.toISOString()
  const anyInjected = loaded.some((one) =>
    one.injected.some((record) => windowFrom === undefined || record.at >= windowFrom),
  )
  if (records.length === 0 && rows.length === 0 && !anyInjected && values.format === "terminal") {
    io.stdout(
      checkouts === null
        ? "no findings recorded yet (the log fills as agent hooks run)\n"
        : `no findings recorded yet in ${checkouts.map((checkout) => checkout.name).join(", ")} (the logs fill as agent hooks run)\n`,
    )
    return 0
  }

  const project = await compile({ root, registry, repos: cachedRepos(home) })
  const notCompiled = project.diagnostics
    .filter((diagnostic) => diagnostic.level === "error")
    .map((diagnostic) => diagnosticText(diagnostic))
  for (const text of notCompiled) io.stderr(`rulecast stats: not compiled: ${text}\n`)
  const from = since?.toISOString()
  // Replayed once, from the start: the trend needs every life, the table those from `since` on.
  const lives = derive(records)
  const rules = ruleStats(lives.filter((life) => from === undefined || life.firstAt >= from))
  const fired = new Set(rules.map((rule) => rule.rule))
  const configured = new Set(project.rules.map((rule) => rule.id))
  const windowed = records.filter((record) => from === undefined || record.at >= from)
  const firstRecord = records.reduce<string | null>(
    (first, { at }) => (first === null || at < first ? at : first),
    null,
  )
  // Touch rules have no detector and never fire a finding; a candidate never runs where it could.
  const detectorRules = project.rules
    .filter((rule) => isDelivering(rule) && rule.detector !== null)
    .map((rule) => rule.id)
  const neverFired = detectorRules.filter((rule) => !fired.has(rule)).sort()
  const runs = ruleRuns(windowed)
  const lastRecord = records.reduce<string | null>((last, { at }) => (last === null || at > last ? at : last), null)
  const trend = withCheckouts(
    weeklyTrend(rows, { since: from ?? null, last: lastRecord ?? rolledUpTo, rolledUpTo }),
    checkouts === null ? null : uncountedLives,
  )
  const review = await readReviewLog(root)
  const skippedLines = skipped + review.skipped
  const counts = harnessCounts(
    windowed.map((record) => ({ ...record, s: sessionOf(record) })),
    rules,
    review.state.corrections,
    from,
    new Set(project.rules.filter(isDelivering).map((rule) => rule.id)),
  )
  const injectedRecords = loaded
    .flatMap((one) => one.injected)
    .filter((record) => from === undefined || record.at >= from)
  const turns = new Map<string, number>()
  for (const record of windowed) if (isAgentTurn(record)) turns.set(record.s, (turns.get(record.s) ?? 0) + 1)
  const citedBy = new Map<string, string[]>()
  for (const rule of project.rules) {
    for (const spec of [...rule.context, ...[...rule.contextByRule.values()].flat()]) {
      const rules = citedBy.get(spec.ref) ?? []
      if (!rules.includes(rule.id)) rules.push(rule.id)
      citedBy.set(spec.ref, rules)
    }
  }
  const injected = injectedRecords.length === 0 ? null : injectedStats(injectedRecords, turns, citedBy)
  if (injected !== null) {
    // `--worktrees`: one session in two checkouts is two rows, each named with its checkout.
    const shownSession = (session: string) => {
      const [id, checkout] = session.split("\u0000")
      return checkout === undefined ? id! : `${id} (${checkout})`
    }
    injected.sessions = injected.sessions.map((one) => ({ ...one, session: shownSession(one.session) }))
    injected.heavySessions = injected.heavySessions.map(shownSession)
    injected.large = injected.large.map((one) => ({ ...one, session: shownSession(one.session) }))
  }
  const document: StatsDocument = {
    schemaVersion: STATS_SCHEMA_VERSION,
    window: {
      since: from ?? null,
      firstRecord,
      lastRecord,
      truncated: rotated && (from === undefined || (firstRecord !== null && firstRecord > from)),
    },
    // The agents' sessions, not runs'; one that has read docs but not stopped yet is one too.
    sessions: new Set([
      ...windowed.filter((record) => !isRun(record)).map(sessionOf),
      ...injectedRecords.map((record) => untagged(record.s)),
    ]).size,
    ...harnessNumbers(counts),
    rules,
    ...(notCompiled.length > 0
      ? { notCompiled }
      : {
          neverFired,
          neverRan: neverFired.filter((rule) => (runs.get(rule) ?? 0) === 0),
          runs: Object.fromEntries(detectorRules.map((rule) => [rule, runs.get(rule) ?? 0])),
          stopBlocks: stopBlocks(windowed),
          unknownRules: [...fired].filter((rule) => !configured.has(rule)).sort(),
        }),
    weekly: { ...trend, summary: project.config.stats.weeklySummary ? "on" : "off" },
    ...(skippedLines > 0 ? { skippedLines } : {}),
    ...(injected === null ? {} : { injected }),
    ...(checkouts === null
      ? {}
      : {
          checkouts: loaded.map((one) => ({
            name: one.checkout!.name,
            root: one.checkout!.root,
            exists: one.checkout!.exists,
            records: one.records.length,
          })),
        }),
  }
  io.stdout(values.format === "json" ? `${JSON.stringify(document, null, 2)}\n` : terminal(document, counts))
  return 0
}
