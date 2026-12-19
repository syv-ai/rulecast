import { TAG } from "../../core/delivery/combine"
import { renderAgentText, repeatedLine } from "../../core/delivery/render-agent"
import { disabledText } from "../../core/disabled"
import { type Adapter, type AdapterInput, type Delivery, type Event, emptyDelivery } from "../../core/types"
import { HOOK_COMMAND, HOOK_SCRIPT, HOOK_SCRIPT_FILE, personalHookCommand, personalHookDir } from "./hook-script"
import { parseClaudeCode } from "./parse"
import { mergeHooks, removeHooks } from "./settings"
import { readTranscript, workspaceMemories, workspaceSessions } from "./transcript"

/**
 * Claude Code replaces longer additionalContext (Stop's included) with a pointer to a file
 * (test/payloads/claude-code/README.md). A block reason or a deny's reason is not capped there; it
 * is held to the same limit as a budget of rulecast's own, so no answer outgrows another.
 */
export const CONTEXT_LIMIT = 10_000

/** Budget handed to commit: far enough below the limit that rendering overhead never crosses it. */
const CONTEXT_BUDGET = 9_000

/**
 * How a preamble names the rules: the config file for one project, the configs with something for
 * the agent when several ran (Delivery.configs). `source` opens a sentence; `files` is what the agent must not change.
 */
interface Configs {
  source: string
  files: string
}

function configsOf(delivery: Delivery): Configs {
  const configs = delivery.configs ?? []
  // One of several had something to say: named as the agent would reach it, which may not be its cwd's.
  if (configs.length === 1) return { source: `rulecast rules (${configs[0]})`, files: configs[0]! }
  if (configs.length === 0) return { source: "rulecast rules (.rulecast-config.yaml)", files: ".rulecast-config.yaml" }
  return { source: `rulecast rules (these configs: ${configs.join(", ")})`, files: "these configs" }
}

/** When the agent must have fixed them: its stop, or (a subagent in auto mode) its hand-back. */
type Before = "you finish" | "you hand back your report"

const BLOCK_PREAMBLE = ({ source, files }: Configs, before: Before) =>
  `${source} found problems in code changed in this session. Fix them before ${before}. ` +
  `If you believe a finding is wrong, say so to the user rather than changing ${files}; add a "rulecast-ignore: <rule> <reason>" comment only if they agree.`

/** Nobody is there to ask: a disputed finding is written down where the run's results are read. */
const UNATTENDED_BLOCK_PREAMBLE = ({ source, files }: Configs, before: Before) =>
  `${source} found problems in code changed in this session. Fix them before ${before}. ` +
  "Nobody is watching this run to ask. If you believe a finding is wrong, leave that code as it is, record the finding and your reason in this run's decisions file or final report, and carry on with the rest. " +
  `Do not change ${files}. A "rulecast-ignore" comment does not silence a finding in code changed in this run.`

/** Unattended, once per prompt: the last block, which turns what is left into the run's report. */
const REPORT_PREAMBLE = ({ source }: Configs, before: Before) =>
  `${source} still find these problems, and rulecast will not block this run for them again ` +
  "(its stop limit is reached, or they have already blocked twice). Do not keep retrying them. " +
  "Record each one as unresolved in your final report, and in this run's decisions file if it keeps one, with why it is unresolved. " +
  (before === "you finish" ? "Then finish." : "Then hand back your report.")

/**
 * Unattended, once per prompt: nothing blocks, but rules did not run (#29). Reported, not repaired:
 * `rulecast install` can rewrite hook settings, and an agent changing rulecast's own setup to get
 * past it is the thing a loop must not learn. Fixing the environment is the pipeline's job.
 */
const INCOMPLETE_PREAMBLE = ({ files }: Configs) =>
  `rulecast could not run some of the rules in ${files}, so your work was not checked against them. ` +
  "Do not try to repair rulecast's setup. State in your final report, and in this run's decisions file if it keeps one, " +
  "that these checks did not run and why. Then finish."

/** Under a block's findings: what the agent's report must say was never checked. */
const NOT_CHECKED = "Not checked (rulecast could not run these rules; say so in your report):"

const CAP_PREAMBLE = "RC warning: the agent stopped with these findings unresolved (stop limit reached)."

const SWEPT_PREAMBLE = "RC note: findings in files changed outside the agent's tool calls (not blocking)."

const DENY_PREAMBLE = ({ source }: Configs) =>
  `${source} refuse this write. Change what you are writing, or the file you are writing it to, and try again.`

/** At a subagent's start: where the project's conventions are written, for it to read. */
const DOCS_PREAMBLE = "This project's conventions are written in these files; read the ones that bear on your task:"

/** At most this many docs are listed; a subagent's start is a pointer, not a reading list. */
const MAX_CONVENTION_DOCS = 8

/**
 * Findings in files changed outside the agent's tool calls never block, and an allowed stop does
 * not continue the turn: the user is the one left to tell. Only those findings: the agent's own
 * warnings were told at its edits and are not news here. Null when no file was swept.
 */
function sweptMessage(delivery: Delivery, event: Event, options: { maxMatchesPerRule: number }): string | null {
  if ((delivery.swept ?? []).length === 0) return null
  const swept = new Set(delivery.swept)
  const onlySwept: Delivery = {
    ...emptyDelivery(),
    findings: delivery.findings.filter((finding) => swept.has(finding.file)),
    templates: delivery.templates,
    omitted: { ...delivery.omitted, findings: delivery.omitted.findings.filter((cut) => cut.swept === true) },
    swept: delivery.swept,
  }
  const sweptText = renderAgentText(onlySwept, { ...options, notices: false, warnings: false })
  return withinLimit(`${SWEPT_PREAMBLE}\n\n${sweptText}`, delivery, event)
}

/** How the notice on a cut answer starts; `rulecast stats` finds the cut by it (commands/hook.ts). */
export const CUT_NOTICE_START = "\n\n…cut to fit Claude Code's hook output limit"

/** Where the rest of a cut delivery can be read: the file commit wrote, else the CLI. */
function cutNotice(delivery: Delivery, event: Event): string {
  const overflow = delivery.overflowPaths
  // Combined from several projects, each one that overflowed wrote its own file; one that fit wrote none.
  if (overflow.length > 0 && (delivery.configs ?? []).length > 1) {
    return `${CUT_NOTICE_START}. The whole delivery of each config that did not fit is in ${overflow.join(" and ")}.`
  }
  if (overflow.length > 0) {
    return `${CUT_NOTICE_START}. The whole delivery is in ${overflow.join(" and ")}.`
  }
  const session = event.session ? `--session ${event.session.id} ` : ""
  return `${CUT_NOTICE_START}. Run \`rulecast run ${session}--format agent\` for the full list.`
}

/**
 * The last resort. The budget in decide() measures what the renderer will produce, so text reaching
 * this point means the estimate was beaten — by a preamble, or by a message longer than any measure
 * of it. Cut at a line, never mid-word: the tail of a delivery is a doc section, and half a sentence
 * of documentation is worse than none.
 */
function withinLimit(text: string, delivery: Delivery, event: Event): string {
  if (text.length <= CONTEXT_LIMIT) return text
  const notice = cutNotice(delivery, event)
  const room = CONTEXT_LIMIT - notice.length
  const cut = text.slice(0, room)
  const lastLine = cut.lastIndexOf("\n")
  return (lastLine > room / 2 ? cut.slice(0, lastLine) : cut.trimEnd()) + notice
}

const NONE = { stdout: "", exitCode: 0 }
const json = (value: unknown) => ({ stdout: JSON.stringify(value), exitCode: 0 })

/** A subagent's start: the project's convention docs as a short list of paths, into its own context. */
function conventionDocs(docs: readonly string[]): { stdout: string; exitCode: number } {
  if (docs.length === 0) return NONE
  const listed = docs.slice(0, MAX_CONVENTION_DOCS)
  const more = docs.length - listed.length
  const lines = [DOCS_PREAMBLE, ...listed.map((doc) => `- ${doc}`), ...(more > 0 ? [`- and ${more} more`] : [])]
  return json({ hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: lines.join("\n") } })
}

/**
 * One of rulecast's own lines to the user: `RC <level>: <message>`, or `RC <level> [checkout]:
 * <message>` for another checkout's (core/delivery/combine.ts marks it), on one line, without the
 * text's own "rulecast: " or a config's path, which only the developer's tools need.
 */
function chrome(level: "note" | "warning" | "error", text: string): string {
  const tagged = new RegExp(`^${TAG}([^${TAG}]*)${TAG}([\\s\\S]*)$`).exec(text)
  const body = (tagged?.[2] ?? text)
    .replace(/^rulecast: /, "")
    // A compile problem names its config and rule: `.rulecast-config.yaml (r/x): …` is `rule r/x: …`.
    .replace(/(^|\s)\S*\.rulecast-config\.yaml \(([^)]+)\): /g, "$1rule $2: ")
    .replace(/(^|\s)\S*\.rulecast-config\.yaml: /g, "$1config: ")
    .replace(/\s*\n\s*/g, " ")
  return `RC ${level}${tagged ? ` [${tagged[1]}]` : ""}: ${body}`
}

export const claudeCodeAdapter: Omit<Adapter, "parse"> & {
  parse(input: unknown, env?: NodeJS.ProcessEnv): AdapterInput | null
} = {
  name: "claude-code",
  label: "Claude Code",
  maxContextChars: CONTEXT_BUDGET,
  /** Recorded from 2.1.278: /compact re-attaches the 5 most recently read, edited or written files. */
  restoredFiles: 5,
  parse(input, env) {
    const parsed = parseClaudeCode(input)
    if (!parsed) return null
    const launchDir = env?.CLAUDE_PROJECT_DIR
    return launchDir ? { ...parsed, launchDir } : parsed
  },
  format(delivery, event, options) {
    if (event.kind === "agent-start") return conventionDocs(delivery.conventionDocs ?? [])
    const text = renderAgentText(delivery, { ...options, notices: false, warnings: false })
    // For the user, never the model: config changes and ignores added this session (spec §9,
    // Oversight), and rule or detector problems, which only the human can fix (§11). One short line
    // each (the developer, 2026-11-15): what rulecast says itself stays out of the way of what the
    // developer chose to have said.
    const problems = delivery.warnings.map((warning) => chrome("warning", warning))
    // Set only at an unattended stop, and said at every one of them, not once (#29).
    const disabled = (delivery.disabled ?? []).map(disabledText)
    const notRun = disabled.length === 0 ? [] : [`RC error: rules that did not run: ${disabled.join("; ")}`]
    const notices = [...(delivery.notices ?? []).map((notice) => chrome("note", notice)), ...problems, ...notRun].join(
      "\n",
    )
    if (event.kind === "verify" && delivery.stop === "incomplete") {
      const reason = `${INCOMPLETE_PREAMBLE(configsOf(delivery))}\n\n${disabled.map((d) => `- ${d}`).join("\n")}`
      const outside = sweptMessage(delivery, event, options)
      const message = [notices, outside].filter((part) => part !== null && part !== "").join("\n\n")
      return json({ decision: "block", reason, systemMessage: message })
    }
    const userOnly = event.kind === "guard" ? NONE : json({ systemMessage: notices })
    // A stop with only repeats has no agent text, and still tells the user (below).
    if (text === "" && !(event.kind === "verify" && repeatedLine(delivery, true) !== null)) {
      return notices === "" ? NONE : userOnly
    }
    const withNotices = (value: Record<string, unknown>) =>
      notices === "" ? value : { ...value, systemMessage: notices }
    switch (event.kind) {
      case "guard":
        // The write has not happened: permissionDecisionReason is what the model is shown instead
        // of the tool's result, so it carries the rule and the section that explains it.
        return json({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: withinLimit(`${DENY_PREAMBLE(configsOf(delivery))}\n\n${text}`, delivery, event),
          },
        })
      case "touch":
      case "edit":
      case "shell-after":
        return json(
          withNotices({
            hookSpecificOutput: {
              // A command or a read that failed fired PostToolUseFailure, which takes context only under its own name.
              hookEventName: event.failed === true ? "PostToolUseFailure" : "PostToolUse",
              additionalContext: withinLimit(text, delivery, event),
            },
          }),
        )
      case "reset":
        return json(
          withNotices({
            hookSpecificOutput: {
              hookEventName: "SessionStart",
              additionalContext: withinLimit(text, delivery, event),
            },
          }),
        )
      case "verify": {
        if (delivery.stop === "block" || delivery.stop === "report") {
          const handback = event.handback === true
          const preamble = (
            delivery.stop === "report"
              ? REPORT_PREAMBLE
              : delivery.unattended === true
                ? UNATTENDED_BLOCK_PREAMBLE
                : BLOCK_PREAMBLE
          )(configsOf(delivery), handback ? "you hand back your report" : "you finish")
          // Before the findings, so the limit's cut, which takes the tail, never takes it.
          const notChecked =
            disabled.length === 0 ? "" : `${NOT_CHECKED}\n${disabled.map((d) => `- ${d}`).join("\n")}\n\n`
          const message = withinLimit(`${preamble}\n\n${notChecked}${text}`, delivery, event)
          // Auto mode: refusing the hand-back keeps the subagent working; a SubagentStop block after
          // it is recorded and lost. Claude Code retries a refused hand-back only so often before
          // the report is lost, which the pipeline's cap stays under (README in test/payloads).
          if (handback) {
            return json(
              withNotices({
                hookSpecificOutput: {
                  hookEventName: "PreToolUse",
                  permissionDecision: "deny",
                  permissionDecisionReason: message,
                },
              }),
            )
          }
          // Attended, findings are context: Stop and SubagentStop take additionalContext, which
          // continues the turn like a block (under the same loop protection) without reading as a
          // blocking error. Unattended, the hold stays a block, worded as one: nobody is watching.
          if (delivery.unattended !== true) {
            return json(
              withNotices({
                hookSpecificOutput: {
                  hookEventName: event.session?.agentId === undefined ? "Stop" : "SubagentStop",
                  additionalContext: message,
                },
              }),
            )
          }
          return json(withNotices({ decision: "block", reason: message }))
        }
        if (delivery.stop === "capReached") {
          const cap = withinLimit(`${CAP_PREAMBLE}\n\n${text}`, delivery, event)
          return json({ systemMessage: notices === "" ? cap : `${notices}\n\n${cap}` })
        }
        // A stop let through: what is still there from earlier stops is the user's to know, not a turn
        // of the agent's (session/decide.ts `repeats`).
        const repeats = repeatedLine(delivery, true)
        const outside = sweptMessage(delivery, event, options)
        const told = [notices, outside, repeats === null ? null : chrome("note", repeats)].filter(
          (part) => part !== null && part !== "",
        )
        return told.length === 0 ? NONE : json({ systemMessage: told.join("\n\n") })
      }
      // Nothing to say before a prompt, a session or a command: these events only record state.
      case "prompt":
      case "start":
      case "shell-before":
        return NONE
    }
  },
  install: {
    markers: [".claude/", "CLAUDE.md"],
    scopes: [
      { scope: "shared", file: ".claude/settings.json" },
      // Read at the git top, and in a worktree from the main checkout (test/payloads/claude-code/README.md).
      { scope: "personal", file: ".claude/settings.local.json", at: "checkout" },
    ],
    // Every entry runs the script; the script finds a rulecast, or says none is installed. A personal
    // entry names it by its absolute path: settings.local.json is read at the git top even when a
    // session starts below it, where $CLAUDE_PROJECT_DIR is (test/payloads/claude-code/README.md).
    command: HOOK_COMMAND,
    commandFor: (scope, dir) => (scope === "personal" ? personalHookCommand(dir) : HOOK_COMMAND),
    dirOf: personalHookDir,
    files: [{ file: HOOK_SCRIPT_FILE, content: HOOK_SCRIPT }],
    merge: mergeHooks,
    remove: removeHooks,
    supportsWriteGuard: true,
  },
  listSessions: workspaceSessions,
  readTranscript,
  listMemories: workspaceMemories,
}
