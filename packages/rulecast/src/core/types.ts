import type { ZodType } from "zod"

import type { DisabledGroup } from "./disabled"

/**
 * `start`: the session began or resumed. `shell-before` / `shell-after`: around one call of the
 * agent's shell tool, whose writes rulecast finds by comparing the working tree (session/tree.ts).
 * `agent-start`: a subagent was launched, in `cwd`; it may be handed pointers to the project's
 * convention docs (Delivery.conventionDocs).
 */
export type EventKind =
  "touch" | "edit" | "verify" | "prompt" | "reset" | "guard" | "start" | "shell-before" | "shell-after" | "agent-start"
export type DetectorEvent = "edit" | "verify"
/**
 * A rule's status ladder (progressive delivery: dark launch, canary, GA). `candidate` delivers
 * nothing and is only backtested (`rulecast test --history`); `warning` delivers; `error` blocks.
 * Whether a rule delivers is asked of `delivers` (detection/select.ts), never of this value.
 */
export const SEVERITIES = ["candidate", "warning", "error"] as const
export type Severity = (typeof SEVERITIES)[number]
export type ReferenceMode = "inject" | "read"

/**
 * What a `guard` event's write would do, as the agent's tool call describes it and before anything
 * has touched the disk. The adapter reports the intent; the pipeline turns it into the file's
 * proposed content, because only the pipeline may read the file it will be applied to.
 */
export interface WriteIntent {
  /** The whole file, for a tool that supplies it (Write).*/
  content?: string
  /** A replacement inside the current file (Edit). */
  edit?: { find: string; replace: string; all: boolean }
  reconstructed?: {
    content: string
    inserts: [number, number][]
    snapshots: { file: string; content: string | null }[]
  }
}

/**
 * Where a run reads the current content of a file from. The working tree for every hook; the index
 * for `rulecast run` on staged files, so a commit is judged as it will be committed; a commit for
 * `--to-ref`, so a push is judged as it will be pushed.
 */
export type ContentSource = { kind: "worktree" } | { kind: "index" } | { kind: "commit"; ref: string }

interface EventBase {
  /** Repo-relative paths (adapters may give absolute ones; the hook command converts them). Empty for prompt, reset, start and shell events. */
  files: string[]
  session?: { id: string; agentId?: string }
  cwd: string
  /**
   * Where the agent's session started; unlike `cwd` it does not follow a `cd`. Set by the hook
   * command (Claude Code: $CLAUDE_PROJECT_DIR), never by an adapter's parse. Absent: `cwd`.
   */
  launchDir?: string
}

/** A shell call, as its before and after events (and the edit an after becomes) carry it. */
interface ShellCall {
  /** Pairs a call's before and after states when the agent's payloads carry an id. */
  toolUseId?: string
  /** After: the command exited non-zero. It may still have written files; an adapter may answer it differently. */
  failed?: boolean
  /** The command as the agent wrote it, when the payload carries it: where it works, not what it changed. */
  command?: string
}

/** One variant per kind, so each carries only what its kind has (plan 21, #11). */
export type Event = EventBase &
  (
    | { kind: "guard"; intent: WriteIntent; intents?: { file: string; intent: WriteIntent }[] }
    | {
        kind: "touch"
        /** From a read: the whole file was read. */
        completeRead?: boolean
        /** The read failed (a file too large to read): the agent asked for it all the same. */
        failed?: boolean
      }
    /** An edit tool's, or a shell call's after that changed files: then it keeps the call's fields. */
    | ({ kind: "edit" } & ShellCall)
    | {
        kind: "verify"
        /** From the CLI: the commit the baseline is read from (the merge base for --from-ref). */
        baseCommit?: string
        /** From the CLI: where current content is read from. Absent: the working tree. */
        content?: ContentSource
        /**
         * A subagent handing its report back to its parent (Claude Code's SubagentHandback): a
         * stop the adapter answers by refusing the hand-back, which keeps the subagent working.
         */
        handback?: boolean
        /**
         * Work the agent started that was still running when it stopped: subagents by agent id,
         * and how many background shell jobs. The working tree is not final while any run.
         */
        running?: { agents: string[]; shells: number }
      }
    | ({ kind: "shell-before" } & ShellCall)
    | ({ kind: "shell-after" } & ShellCall)
    | { kind: "prompt" | "reset" | "start" | "agent-start" }
  )

/** `Omit` over each variant of a union, which plain `Omit` collapses into one. */
export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

export interface Match {
  file: string
  /** 1-based. */
  line: number
  endLine: number
  column: number
  text: string
  /**
   * Exactly the names the detector declared for the rule, plus, on a `scope: removed` finding, its
   * counts (REMOVED_VARIABLES).
   */
  captures: Record<string, string>
  /**
   * The match is about the file as a whole (a hook would reformat it), not the lines it spans, so
   * its id (core/finding-id.ts) hashes its text and captures. A kind whose every match is the
   * whole file says so once, with `Detector.wholeFile`.
   */
  wholeFile?: true
  /**
   * The source at the match is itself sensitive (a secret) and `text` was redacted: its id hashes
   * the text and captures, never the source line.
   */
  redacted?: true
  /**
   * Captures that are not part of what the finding *is*, only of what its message says: a removed
   * finding's counts, which change with every further deletion while the finding stays the same.
   * Whatever identifies a finding across runs (the stop gate's `findingKey`, a finding id) leaves
   * them out, as it does a detector's own volatile captures.
   */
  volatileCaptures?: readonly string[]
  /**
   * The tool's own page for the lint rule behind the match, as the tool's output gave it; absent
   * when it gave none. Not a capture and not part of what the finding is: no id hashes it.
   */
  docs?: string
}

/** A line defining something (a class, a function, a type) that a change removed from a file. */
export interface RemovedDefinition {
  file: string
  line: string
}

export interface ChangeSet {
  /** 1-based inclusive ranges in the current file. */
  changedLines: [start: number, end: number][]
}

export interface Cache {
  get<T>(key: string): Promise<T | undefined>
  set(key: string, value: unknown): Promise<void>
}

export interface ResolvedReference {
  /** "conventions/api-access.md#frontend-data-flow" */
  ref: string
  content: string
}

export const LLM_PROVIDERS = ["claude-code", "opencode", "pi", "codex", "anthropic", "openai-compatible"] as const
export type LlmProviderName = (typeof LLM_PROVIDERS)[number]

/** Project-level `llm` settings from .rulecast-config.yaml (spec §6, §12). */
export interface LlmSettings {
  provider: LlmProviderName
  /** The model for llm rules that name none; null when the developer has not agreed to llm rules. */
  model: string | null
  /** Overrides the provider's own endpoint; the only way to reach Azure OpenAI or Ollama. */
  baseUrl: string | null
  apiKeyEnv: string
  maxFilesPerVerify: number
}

/** Project settings the core passes to every detector run; only `llm` reads them today. */
export interface DetectorSettings {
  llm: LlmSettings
}

export function defaultDetectorSettings(): DetectorSettings {
  return {
    llm: { provider: "claude-code", model: null, baseUrl: null, apiKeyEnv: "ANTHROPIC_API_KEY", maxFilesPerVerify: 10 },
  }
}

export interface DetectorRuleInput<Config> {
  id: string
  config: Config
  files: string[]
  context: ResolvedReference[]
}

export interface DetectorRun<Config> {
  event: DetectorEvent
  rules: DetectorRuleInput<Config>[]
  /**
   * The file's content, null when it no longer exists. A detector that can read a file itself must
   * use this instead: before a write, the content that matters is the one the agent proposed, which
   * is not on disk and never will be if the write is refused.
   */
  read(file: string): Promise<string | null>
  /**
   * False when the files are not as they are on disk — a staged run reads the index, `--to-ref` a
   * commit — and this detector declared `takesContent`: it must read through `read` and hand the
   * text to its tool under the file's path, never let the tool open the path. Absent: true.
   */
  fromDisk?: boolean
  /** File absent = no baseline, the whole file is new. */
  changes: ReadonlyMap<string, ChangeSet>
  /**
   * At a verify with a base commit: the definitions the whole change removed from its files, read
   * once on first call (core/baseline/removed-definitions.ts). Absent: nothing to compare with.
   */
  removedDefinitions?: () => Promise<RemovedDefinition[]>
  cache: Cache
  /** Project settings from .rulecast-config.yaml; a detector that needs none ignores them. */
  settings: DetectorSettings
  cwd: string
  signal: AbortSignal
  /**
   * `Date.now()` after which this run's results are discarded (§13). A detector whose work is
   * synchronous must bound itself against this: `signal` cannot help it, because the timer that
   * fires it only runs when the event loop is free, and synchronous work is what keeps it busy.
   */
  deadlineAt: number
  /**
   * Attach each finding's `fix`, for a rule whose config carries one. Set only by `rulecast fix`
   * and `rulecast test`, never on a hook's path: rulecast never rewrites an agent's file behind its
   * back. Absent: false, and a detector computes no edit.
   */
  fixes?: boolean
}

/**
 * One replacement in a file: the text `read` returned, from `start` to `end` (UTF-16 code units,
 * the indexes a JavaScript string uses; end exclusive), becomes `text`.
 */
export interface TextEdit {
  start: number
  end: number
  text: string
}

export interface DetectorResult {
  /** `fix`: only when the run asked for `fixes` and the rule's config has one. */
  findings: { rule: string; match: Match; fix?: TextEdit }[]
  /** rule null = the whole run failed. */
  errors: { rule: string | null; message: string }[]
}

export interface DetectorWarm<Config> {
  /**
   * Every rule of this detector kind in the project. `files`, when the caller listed the project's
   * files: the root-relative ones the rule matches, so a check can ask from where the rule would run.
   */
  rules: { id: string; config: Config; files?: string[] }[]
  cache: Cache
  cwd: string
  signal: AbortSignal
}

export interface DetectorCheck<Config> {
  /**
   * Every rule of this detector kind in the project. `files`, when the caller listed the project's
   * files: the root-relative ones the rule matches, so a check can ask from where the rule would run.
   */
  rules: { id: string; config: Config; files?: string[] }[]
  /** Project settings from .rulecast-config.yaml; the same value a run gets. */
  settings: DetectorSettings
  /** The process environment, so a check can look for credentials without reaching for process.env. */
  env: Readonly<Record<string, string | undefined>>
  cwd: string
  signal: AbortSignal
}

/** One thing `rulecast doctor` asked a detector about, and the answer (spec §5). */
export interface CheckResult {
  /** What was checked, as a person would name it: "ruff", "ast-grep", `model "haiku"`. */
  what: string
  level: "ok" | "warning" | "error"
  /** Why: a resolved path when it worked, the reason when it did not. */
  detail: string
  /** The rules this result decides the fate of; empty when it is about the kind as a whole. */
  rules: string[]
}

export interface Detector<Config> {
  kind: string
  /** Input is unknown: schemas may apply defaults and refinements. */
  schema: ZodType<Config, unknown>
  captures(config: Config): string[]
  events(config: Config): DetectorEvent[]
  /**
   * Whether this detector reads only through `read`, and so can judge a write before it happens
   * (`refuse_write`). False for anything that hands a path to another program: the proposed file is
   * not on disk, so ruff, eslint, ast-grep's CLI or a `command` script would judge the old one.
   */
  guards?: boolean
  /**
   * Each file costs money or a third party sees it (§6, Consent). The core never preselects such a
   * rule in `init`, never runs it as a side effect — no container measurement on `touch`, no `doctor` dry
   * run, no `rulecast test` without a rule id — and budgets the files it is given per event.
   *
   * The core asks this rather than a kind name, the way it asks `guards`, so a second metered
   * detector needs no edit to the core.
   */
  metered?: boolean
  /** For the catalog's consent line: what one rule of this kind costs and where the file goes. */
  cost?(config: Config): string
  /**
   * Why this rule cannot run with the project's settings, or null. Asked once per rule at compile,
   * so `validate` says it rather than a hook failing later; a problem disables the rule.
   */
  settingsProblem?(config: Config, settings: DetectorSettings): string | null
  /**
   * Most files this detector is given in one verify; the most recently edited are kept (§6).
   * `setting` names the config key that raises it, because a warning that does not name its lever
   * leaves nobody knowing what to do.
   */
  fileBudget?(settings: DetectorSettings): { max: number; setting: string }
  /** Added to a verify timeout's warning, when this kind can legitimately need far longer. */
  timeoutHint?: string
  /**
   * A match is the whole file rather than a range in it, so any write to a matching file is
   * evidence for `refuse_write`, not only a write that inserts the matched text.
   */
  wholeFile?: boolean
  /**
   * A file the run deleted is a match: the rule asks whether the file was changed, not what it
   * holds, and a delete is a change (both leads, 0.19.0). Such a rule is given no deleted file to
   * run on; the pipeline makes the finding itself (core/pipeline-detect.ts).
   */
  deletions?: boolean
  /**
   * This rule's tool can be handed a file's content under its real path (ruff `--stdin-filename`,
   * a model prompt). When the content is not the working tree, such a rule is run with
   * `fromDisk: false`; one that cannot is given a scratch copy instead, which configuration keyed
   * on the file's path no longer matches (spec §12).
   */
  takesContent?(config: Config): boolean
  /**
   * This rule's tool reads the whole project (imports, a venv, node_modules), so a scratch copy of
   * the files breaks it. When the content is not the working tree, such a rule runs on the working
   * tree if its files there equal the content, and is skipped with a warning otherwise: rulecast
   * never stashes to make them equal (spec §12).
   */
  wholeProject?(config: Config): boolean
  /**
   * Captures whose value differs between two runs over the same content (a model's `reason`). A
   * finding's id (core/finding-id.ts) leaves them out, so it stays the same from run to run.
   */
  volatileCaptures?: readonly string[]
  /**
   * This rule's config carries a fix that `rulecast fix` may apply: with `DetectorRun.fixes`, its
   * findings come with a `fix`. A detector that declares it must read only through `read`, because
   * fixes are applied over several passes in memory before anything is written. The core asks this
   * rather than a kind name, so `fix` on any other detector is refused with no edit to the core.
   */
  fixable?(config: Config): boolean
  run(input: DetectorRun<Config>): Promise<DetectorResult>
  /** Optional: build expensive caches ahead of events (rulecast warm, §13). */
  warm?(input: DetectorWarm<Config>): Promise<void>
  /** Optional: report what this detector's rules need from the environment (rulecast doctor, §5). */
  check?(input: DetectorCheck<Config>): Promise<CheckResult[]>
}

export interface Finding {
  /**
   * Stable across runs (core/finding-id.ts): the same violation keeps it when lines above it move.
   * A merged finding (`count` > 1) carries the id of the match it shows, the earliest in the file.
   */
  id: string
  rule: string
  severity: Severity
  status: "new" | "preexisting"
  file: string
  line: number
  endLine: number
  column: number
  message: string
  count: number
  /** The detector's captures and the matched text, for a grouped rendering's per-site line. */
  captures?: Record<string, string>
  /** `rulecast fix` can apply this rule's fix. Present only when true. */
  fixable?: true
  /**
   * What the finding's lint rule points to: the project's section for it (`context_by_rule`, the
   * ref as delivered), else the tool's own page. Absent when there is neither.
   */
  docs?: { ref: string } | { url: string }
}

export interface DeliveredReference {
  ref: string
  state: "full" | "pointer" | "read" | "missing"
  content?: string
  reason?: "mode" | "budget" | "tooLarge"
  /** State "read" of a reference from a rule repo: the absolute path of the file to read. */
  location?: string
}

/** What the context budget left out. A renderer says how much is missing; it never recomputes it. */
export interface Omitted {
  /**
   * Findings of a rule that is still delivered. `files`: how many files they were in that no
   * delivered finding of the rule is in (what the rule's total adds). `inFiles`: every file they were
   * in, as displayed, which is what "…and N more in M files" counts; a cut finding is often in a
   * file that is already shown. Absent in a delivery written before it existed.
   */
  findings: { rule: string; count: number; files: number; inFiles?: string[]; swept?: true }[]
  /** Rules dropped whole, with their findings: only when the floor itself did not fit. */
  rules: number
  preexisting: number
}

export interface Delivery {
  findings: Finding[]
  /**
   * Pre-existing findings in full, for `rulecast run`'s JSON and SARIF (PipelineOptions.listPreexisting).
   * Absent under a hook: an agent is given `preexistingSummary` instead.
   */
  preexisting?: Finding[]
  preexistingSummary: { rule: string; file: string; count: number }[]
  references: DeliveredReference[]
  touches: string[]
  /**
   * At an agent's stop. `report`: unattended only — the gate will not block for these findings
   * again, so the agent is held once more to record them as unresolved (session/decide.ts `gate`).
   * `incomplete`: unattended only — nothing blocks, but configured rules did not run, so the main
   * agent is held once per prompt to say in its report that those checks did not happen.
   */
  stop: "block" | "allow" | "capReached" | "report" | "incomplete" | null
  /** Decided in unattended mode: nobody answers the agent, so the adapter words its stop for that. */
  unattended?: true
  warnings: string[]
  /** `message` template per rule with findings: the skeleton a grouped rendering prints once. */
  templates: Record<string, string>
  omitted: Omitted
  /**
   * Where the untrimmed delivery was written, one per project whose floor did not fit; empty when
   * everything fit. Several only when deliveries were combined (delivery/combine.ts).
   */
  overflowPaths: string[]
  /**
   * Combined from several projects (delivery/combine.ts): the config of each one with something for
   * the agent, relative to where the agent is, nearest first. Absent: one project, whose config the
   * adapter need not name.
   */
  configs?: string[]
  /** The findings are in files the agent's shell command changed: the title says so. Absent: an edit tool. */
  via?: "shell"
  /**
   * Files with findings that changed outside the agent's tool calls (spec §9, Shell edits): printed
   * under their own heading, after the agent's own, and never blocking. Set at a stop.
   */
  swept?: string[]
  /**
   * Findings of `refuse_write` rules in files the agent changed with its shell (spec §9, Shell
   * edits): the write could not be refused before it happened, so the agent is told to revert it.
   * `dirtyAtStart`: the file had the user's uncommitted changes, so reverting the whole file is wrong.
   * `shared`: another agent's shell call ran at the same time, so part of the change may be theirs
   * and reverting the whole file is wrong too.
   */
  refused?: { file: string; rule: string; dirtyAtStart: boolean; shared?: true }[]
  /**
   * At an attended stop: findings an earlier stop already sent this agent, still there in a file
   * unchanged since (session/decide.ts `repeats`). Named, never blocking, and without their rule text:
   * as many as the line's share of the budget holds, by rule and file, and `repeatedMore` counts the
   * findings of the rest.
   */
  repeated?: { rule: string; file: string }[]
  repeatedMore?: number
  /**
   * The same findings when the set is the one an earlier stop already listed (#90): how many, and
   * their rules. Said to the agent at a block, never to the user.
   */
  repeatedCount?: { count: number; rules: string[] }
  /** How many of the findings an earlier stop listed as still there are fixed since: said once. */
  repeatedFixed?: { fixed: number; of: number }
  /**
   * For the user, not the agent (spec §9, Oversight): the config changed this session, ignores were
   * added. Attached after the budget is spent and never part of agent context under a hook adapter.
   */
  notices?: string[]
  /**
   * Configured rules that did not run (#29), grouped by why. Set at every stop in unattended mode —
   * not once per context, as warnings are — and on every `rulecast run`. Never priced into the budget.
   */
  disabled?: DisabledGroup[]
  /**
   * For the agent, each said once per session: what changes how it should read this delivery, such
   * as another agent's shell call running alongside its own. Printed first, so a cut never drops it.
   */
  agentNotices?: string[]
  /**
   * At a subagent's start: the project's convention docs, as paths from the agent's cwd, for the
   * subagent to read. Paths only, never their content.
   */
  conventionDocs?: string[]
}

export interface AdapterInput {
  /** The agent's directory; the project root is found from it. */
  cwd: string
  launchDir?: string
  /** null: nothing to run for this input. */
  event: Event | null
  /** Start detector warm-up (§13). */
  warmup: boolean
  /**
   * The agent type the payload names, when it names one: on a main-thread event, the type the
   * session runs as (Claude Code's `--agent`); on a subagent's, that subagent's. Internal agents
   * (compaction, say) report the session's type, which is how a subagent stop tells them apart.
   */
  agentType?: string
  /**
   * Directories the agent now works in, from its own tool calls (Claude Code: EnterWorktree,
   * ExitWorktree): their projects become the agent's before it edits anything there. `event` is
   * null; `session` says whose they are.
   */
  workDirs?: { dirs: string[]; session: { id: string; agentId?: string } }
}

export type InstallScope = "shared" | "personal"

export interface AdapterInstall {
  /** Paths whose presence means the project uses this agent (init); a trailing "/" means a directory. */
  markers: string[]
  /** Settings files, repo-relative, that hooks can be written to. */
  /**
   * `at: "checkout"`: the agent reads this file at the top of the checkout a session starts in (a
   * linked worktree's: the main checkout's top), not where the session starts.
   */
  scopes: {
    scope: InstallScope
    file: string
    at?: "checkout" | "launch" | "user"
    userDir?: { env: string; fallback: string }
    filesPrefix?: string
    files?: AdapterInstall["files"]
    referenceMode?: "command" | "value"
  }[]
  /** The command every hook entry runs, unless `commandFor` says otherwise for a scope. */
  command: string
  /**
   * The command a settings file of `scope` runs when installed in `dir`: a personal file, never
   * committed, may name this machine's paths. Absent: `command` everywhere.
   */
  commandFor?(scope: InstallScope, dir: string): string
  /** The directory a command of `commandFor`'s names, or null: for a caller that plans without it. */
  dirOf?(command: string): string | null
  /**
   * Files the hooks need beside the settings, relative to the settings' directory, with the content
   * install writes. Generated: one that differs is rewritten.
   */
  files: { file: string; content: string; protected?: boolean }[]
  ownershipFile?: string
  /**
   * Adds the hooks. `updated` (optional, for adapters that can tell): the adapter's own hooks whose
   * command differed from `command` and were rewritten — an older install upgraded in place.
   * `upgradeOnly`: rewrite the hooks that are there and add none, for a second settings file.
   * `guard`: whether a hook that refuses writes is wanted (a config they serve has a refuse_write
   * rule); default true. False leaves it out, and removes one an older install wrote.
   */
  merge(
    settings: unknown,
    command: string,
    verifyMs: number,
    options?: { upgradeOnly?: boolean; guard?: boolean },
  ): { settings: unknown; added: string[]; updated?: string[] }
  remove(settings: unknown): { settings: unknown; removed: string[] }
  projectDiscovery?: "ancestors" | "launch"
  activationNotice?: string
  supportsWriteGuard?: boolean
}

export interface Adapter {
  name: string
  /** Shown to people: "Claude Code". */
  label: string
  /** Budget handed to commit (§9); null = unlimited. */
  maxContextChars: number | null
  /** Recently read or edited files the agent re-attaches to its context after compaction; reset re-delivers their touch context (§9). 0 = none. */
  restoredFiles: number
  /** null: not an input this adapter handles. */
  parse(input: unknown, env?: NodeJS.ProcessEnv): AdapterInput | null | Promise<AdapterInput | null>
  format(
    delivery: Delivery,
    event: Event,
    options: { maxMatchesPerRule: number },
  ): { stdout: string; exitCode: number; modelText?: string }
  /** null: the agent has no hooks to install. */
  install: AdapterInstall | null
  /**
   * The workspace's session transcripts, one per session, as the agent writes them: discovery
   * only, no session is parsed. A session launched outside the workspace is not one of them.
   * null: the agent keeps no transcript rulecast can read.
   */
  listSessions: ((root: string, env: Readonly<Record<string, string | undefined>>) => Promise<SessionFile[]>) | null
  /**
   * What a session's transcript says, lines `fromLine` (0-based) up to `toLine` (not read), in line
   * order: the developer's own words, and what the agent did. The harness's record format stays
   * behind this port; what survives and how it is cut is the review's (core/review/sources.ts).
   * null: the agent keeps no transcript rulecast can read.
   */
  readTranscript: ((path: string, fromLine: number, toLine: number) => AsyncIterable<TranscriptEntry>) | null
  /**
   * The workspace's memories: what the agent keeps between sessions about this project, one fact a
   * file, written from the developer's corrections. null: the agent keeps none rulecast can read.
   */
  listMemories: ((root: string, env: Readonly<Record<string, string | undefined>>) => Promise<MemoryFile[]>) | null
}

/** One memory: a Markdown file the agent wrote. */
export interface MemoryFile {
  name: string
  path: string
}

/**
 * One thing a transcript says. The developer's words are what they typed (`prompt`), their answer to
 * the agent's question (`answer`) and their feedback on a tool call they rejected (`rejection`);
 * another agent's or session's message, a subagent's report, a notification or a summary is not.
 * The agent's are its text and its tool calls, by name and primary input.
 */
export type TranscriptEntry =
  | { line: number; at: string | null; by: "developer"; via: "prompt" | "answer" | "rejection"; text: string }
  | { line: number; at: string | null; by: "agent"; text: string }

/** One session's transcript: an append-only JSONL file. */
export interface SessionFile {
  session: string
  path: string
  /** The session this process runs in, as the agent's environment names it. */
  running?: true
}

export function emptyDelivery(): Delivery {
  return {
    findings: [],
    preexistingSummary: [],
    references: [],
    touches: [],
    stop: null,
    warnings: [],
    templates: {},
    omitted: { findings: [], rules: 0, preexisting: 0 },
    overflowPaths: [],
  }
}
