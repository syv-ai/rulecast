import { EXIT_CODES, TRY_REPO_EXIT_CODES } from "../adapters/cli/contract"
import { VERSION } from "../core/version"

/** Basic commands are listed by `rulecast help`; advanced ones only by `rulecast help --all`. */
export type CommandTier = "basic" | "advanced"

export interface CommandHelp {
  name: string
  tier: CommandTier
  synopsis: string
  /** One line, for `rulecast help`. */
  summary: string
  flags: [flag: string, text: string][]
  /** Printed after the flags: what a script needs to know beyond them. */
  notes?: string[]
}

/** `run` and `try-repo` share the contract a loop branches on; try-repo's 2 also covers its own repo. */
const exitNotes = (codes: [code: number, meaning: string][]) => [
  "Exit codes:",
  ...codes.map(([code, meaning]) => `  ${code}  ${meaning}`),
  "The JSON and SARIF output is documented in agents/reference/output.md.",
]

/**
 * Every command, once. The usage text, each `<command> --help` and the README's command table are
 * all this list (test/commands/help.test.ts holds the README to it), so a flag cannot be documented
 * in one place and missing from another — which is how `test --against` came to be in the README and
 * absent from the usage.
 */
export const COMMANDS: CommandHelp[] = [
  {
    name: "init",
    tier: "basic",
    synopsis:
      "rulecast init [--agent <name>... | --no-agents] [--scope shared|personal] [--catalog id,id] [--generated path,path] [--vendored path,path] [--llm-model <name>] [--llm-provider <name>] [--conventions <path>] [--weekly-summary] [--dry-run] [--format terminal|json]",
    summary: "Set rulecast up: config, settings, catalog rules, agent hooks",
    flags: [
      [
        "--agent <name>",
        "Install hooks for claude-code, pi or codex; repeatable. Default: detected agents, else Claude Code",
      ],
      ["--no-agents", "Install no agent hooks"],
      ["--scope shared|personal", "Write hooks to the shared (default) or the personal settings file"],
      ["--catalog id,id", "Adopt these catalog rules (--dry-run lists the ones that fit)"],
      ["--generated path,path", "Cover these generated paths with generated-code (--dry-run lists them)"],
      ["--vendored path,path", "Cover these vendored paths with vendored-code (--dry-run lists them)"],
      ["--llm-model <name>", "Allow llm rules, and run those that name no model on this one (e.g. haiku)"],
      ["--llm-provider <name>", "claude-code (default), codex, pi, opencode, anthropic or openai-compatible"],
      ["--conventions <path>", "The file or folder where new conventions are written"],
      ["--weekly-summary", "Keep 26 weeks of per-week counts for rulecast stats beside this config's findings log"],
      [
        "--dry-run",
        "Write nothing; show what was found and every file that would be written. Fetches the catalog's rule data at its latest tag (or the config's pin) to show which rules fit",
      ],
      ["--format", "terminal or json"],
    ],
    notes: [
      "Run by a coding agent after the developer approved the setup (agents/SETUP.md). Re-running adds",
      "what is missing, replaces a setting given a new value and names the old one, and leaves the rest.",
      "The JSON writes every < as \\u003c, so it can be pasted into an HTML page's data block as it is.",
    ],
  },

  {
    name: "install",
    tier: "basic",
    synopsis: "rulecast install [--agent <name>]... [--scope shared|personal]",
    summary: "Add the agent hooks, or upgrade them, and fetch missing rule repos",
    flags: [
      ["--agent <name>", "Only claude-code, pi or codex; repeatable. Default: detected agents, else Claude Code"],
      ["--scope shared|personal", "Write to the shared or the personal settings file"],
    ],
  },
  {
    name: "uninstall",
    tier: "basic",
    synopsis: "rulecast uninstall [--agent <name>]... [--scope shared|personal]",
    summary: "Remove the agent hooks rulecast added",
    flags: [
      ["--agent <name>", "Only this agent; repeatable"],
      ["--scope shared|personal", "Only the shared or the personal settings file. Default: both"],
    ],
  },
  {
    name: "run",
    tier: "basic",
    synopsis:
      "rulecast run [RULE_ID] [--all-files | --files F...] [--from-ref A [--to-ref B]] [--summary] [--format terminal|agent|json|sarif] [--session <id>] [--llm | --no-llm] [--records <dir> [--records-session <id>]]",
    summary: "Check staged files (the default), changed files, or everything",
    flags: [
      ["RULE_ID", "Run only this rule"],
      ["--all-files", "Every file git knows about, with the adoption backlog"],
      ["--files F...", "These files"],
      ["--from-ref A", "Files changed since the merge base with A, judged against it"],
      ["--to-ref B", "With --from-ref: up to B, read at B (pre-push, CI)"],
      ["--summary", "Print the backlog instead of every finding"],
      ["--format", "terminal, agent, json or sarif"],
      ["--session <id>", "The files an agent session edited, as at its Stop"],
      ["--llm", "Include metered (llm) rules in a staged run, which skips them by default"],
      ["--no-llm", "Skip metered (llm) rules in any run"],
      ["--commit-msg FILE", "Judge the commit message in FILE with the stages: [commit-msg] rules, and nothing else"],
      ["--quiet", "Print nothing when the run is clean (the git hooks pass it); findings print as usual"],
      ["--records <dir>", "Also write this run's findings records to <dir>, one new file per run (CI, cloud)"],
      [
        "--records-session <id>",
        "The session the records belong to, stored as run:<id> (a CI job: its PR branch). Default: the branch, else the commit",
      ],
    ],
    notes: [
      "With --all-files or --files, findings listed in a committed .rulecast/baseline.json are",
      "pre-existing (see rulecast baseline).",
      ...exitNotes(EXIT_CODES),
    ],
  },
  {
    name: "baseline",
    tier: "advanced",
    synopsis: "rulecast baseline [--prune | --force] [--no-llm]",
    summary: "Record today's findings, so full-repo runs fail only on new ones",
    flags: [
      ["--prune", "Drop the entries that are no longer found; never adds one"],
      ["--force", "Rewrite the file: every current finding becomes pre-existing"],
      ["--no-llm", "Skip metered (llm) rules: named as left out; --force and --prune keep their entries"],
    ],
    notes: [
      "Writes .rulecast/baseline.json. Commit it. run --all-files and run --files then treat the",
      "findings it lists as pre-existing. Sessions and --from-ref keep their own baseline, and",
      "wherever a ref exists --from-ref is the better one: it never needs maintaining.",
      "Without --prune, exits 3 and writes nothing when a rule could not run; --prune drops only",
      "what it could check and exits 3. --force keeps the old entries of rules that did not run.",
    ],
  },
  {
    name: "fix",
    tier: "basic",
    synopsis: "rulecast fix [RULE_ID] (--all-files | --files F... | --from-ref A) [--dry-run] [--format terminal|json]",
    summary: "Apply regex and ast-grep rules' fixes; --dry-run prints the diff",
    flags: [
      ["RULE_ID", "Only this rule's fix"],
      ["--all-files", "Every file git knows about"],
      ["--files F...", "These files"],
      ["--from-ref A", "Files changed since the merge base with A"],
      ["--dry-run", "Print the diff and write nothing"],
      ["--format", "terminal or json"],
      ["--llm | --no-llm", "Passed to the check after the fixes, as for run"],
    ],
    notes: [
      "Pre-existing findings are fixed too. A rule whose fix fails its own examples is skipped.",
      "After writing, the files are checked as rulecast run checks them, and the exit code is run's.",
      "With --dry-run nothing is written, so the exit code is an estimate: the findings left after the",
      "fixes, as far as the rules that fix can tell.",
      ...exitNotes(EXIT_CODES),
    ],
  },
  {
    name: "list",
    tier: "basic",
    synopsis: "rulecast list [RULE_ID] [--catalog] [--format terminal|json]",
    summary: "Show every configured rule: where it comes from, what it matches, what it cites",
    flags: [
      ["RULE_ID", "Only this rule, with its message and the text of the sections it cites"],
      ["--catalog", "The catalog's rules and packs instead, marking the ones already configured"],
      ["--format", "terminal or json"],
    ],
  },
  {
    name: "add",
    tier: "basic",
    synopsis: "rulecast add <id|pack>...",
    summary: "Add catalog rules or packs, such as loop-safety, to the nearest config",
    flags: [["id|pack", "A catalog rule id, or a pack's name for all of its rules"]],
    notes: ["Rules already configured are skipped. The config is validated after writing."],
  },
  {
    name: "test",
    tier: "basic",
    synopsis:
      "rulecast test [RULE_ID] [--against PATH... | --history [--commits N] [--yes] [--label]] [--max-rate N] [--format terminal|json]",
    summary: "Run each rule's good/bad examples; --against and --history say how much it would flag",
    flags: [
      ["RULE_ID", "Only this rule. Needed for llm rules, which cost money per example"],
      [
        "--against PATH...",
        "Fire the rule over real files and count what it finds; without RULE_ID, every rule, one line each",
      ],
      [
        "--history",
        "Judge RULE_ID on recent commits that change its files, on what each commit added, as a session judges an edit",
      ],
      ["--commits N", "With --history: how many commits (default 20, or 10 for an llm rule)"],
      [
        "--runs N",
        "Run the examples N times (up to 20) and say how many runs passed; any failed run fails the rule. For llm rules",
      ],
      [
        "--yes",
        "With --history: run an llm rule, which costs one model call per file per commit. Without it, the cost is printed",
      ],
      [
        "--label",
        "With --history: write the findings to .rulecast/history/ to mark real or false; marks give a precision",
      ],
      [
        "--max-rate N",
        "With --against: exit 1 when a rule flags more than this share (0 to 1) of the files it matches (not applied under 25). With --history: of the commits (not applied under 10)",
      ],
      ["--format", "terminal or json"],
    ],
  },
  {
    name: "audit",
    tier: "basic",
    synopsis: "rulecast audit [--ci] [--strict] [--yes] [--format terminal|json]",
    summary: "Every rule's enforcer, proven on its examples, and the written conventions no rule covers",
    flags: [
      ["--ci", "Run every external check for real; without it, a passing proof recorded earlier is reused"],
      [
        "--strict",
        "Exit 1 on a rule without both a bad and a good example, or a convention section no delivering rule covers",
      ],
      ["--yes", "Run llm rules' examples too, which costs one model call per example"],
      ["--format", "terminal or json"],
    ],
    notes: [
      "Exit codes:",
      "  0  every proof holds",
      "  1  a proof is broken or a rule did not compile; with --strict, also unproven, uncovered or candidate-only",
      "  2  rulecast could not run",
    ],
  },
  {
    name: "stats",
    tier: "basic",
    synopsis: "rulecast stats [--since 30d] [--worktrees GLOB] [--from DIR] [--format terminal|json]",
    summary: "Per-rule outcomes from agent sessions: fired, fixed, ignored, noisy",
    flags: [
      ["--since", "Only findings first reported in this window: 30d, 12h, or a date (UTC)"],
      [
        "--worktrees GLOB",
        "Read this project's log in every checkout of the repository whose directory name matches (* for all), removed ones included; repeatable",
      ],
      [
        "--from DIR",
        "Also read the records in DIR: segments rulecast run --records wrote, or a copied log; each record counts once; repeatable",
      ],
      ["--format", "terminal or json"],
    ],
    notes: [
      "Read from a local log of finding ids, rule ids, files and lines that agent hooks write; never any code.",
      "The JSON is documented in agents/reference/stats.md.",
    ],
  },
  {
    name: "review",
    tier: "basic",
    synopsis:
      "rulecast review [--from DIR] [--format terminal|json] | --adopt ID | --decline ID | --record-correction JSON [--project PATH] | --done REPORT | --sources REPORT [--source ID]",
    summary: "Proposals from the evidence since the last review: repair, demote, promote, graduate",
    flags: [
      [
        "--from DIR",
        "Also read the records in DIR: segments rulecast run --records wrote, or a copied log; each record counts once; repeatable",
      ],
      ["--format", "terminal or json"],
      ["--adopt ID", "Record that a current proposal is adopted, and its metric now, before the change is made"],
      ["--decline ID", "Record that a current proposal is declined: it is not proposed again"],
      [
        "--record-correction JSON",
        'Record a correction the developer confirmed: {"s","turnAt","sentence","outcome":"rule|existing|declined","rule","layer"}',
      ],
      ["--project PATH", "With --record-correction: the project it belongs to. Default: the nearest config"],
      ["--done REPORT", "Mark exactly what a saved review --format json report showed as reviewed"],
      [
        "--sources REPORT",
        "Print what a saved report's sources say, for mining: the developer's words in each transcript with the agent's actions before them, and each memory and doc section",
      ],
      ["--source ID", "With --sources: only this source; repeatable"],
    ],
    notes: [
      "Writes only .rulecast/review.jsonl in each project (and .rulecast/.gitattributes beside it); never a config.",
      "Commit both. /rulecast:review walks you through a review.",
      "Exit codes:",
      "  0  the report, or the decision recorded",
      "  2  rulecast could not run: usage (an unknown proposal id, an invalid correction), or a config file that does not load",
    ],
  },
  {
    name: "replay",
    tier: "advanced",
    synopsis:
      "rulecast replay <claude-code|codex|pi> [--sessions N] [--session-dir DIR] [--rule ID]... [--llm [--yes]] [--format terminal|json]",
    summary: "What your rules would have told the agent in its recent sessions, from their transcripts",
    flags: [
      ["--sessions N", "The newest N sessions in this project (default 20)"],
      [
        "--session-dir DIR",
        "Pi only: override native session storage (otherwise uses Pi's environment/settings/default)",
      ],
      ["--rule ID", "Only this rule; repeatable"],
      ["--llm", "Include llm rules: prints the model calls it would take. Add --yes to make them"],
      ["--format", "terminal or json"],
    ],
    notes: [
      "Reads Claude Code transcripts, Codex rollouts, or Pi native JSONL sessions for this exact project; judges recorded edits and turns from them alone.",
      "Pi uses PI_CODING_AGENT_DIR or ~/.pi/agent, with PI_CODING_AGENT_SESSION_DIR or sessionDir settings overriding its encoded-cwd session directory. Only the last persisted leaf's branch is replayed; forks are separate sessions, not subagents.",
      "Rules whose tool needs files on disk, and edits made through Bash, are not judged. Nothing is written to the findings log.",
      "The JSON is documented in agents/reference/stats.md.",
    ],
  },
  {
    name: "validate",
    tier: "basic",
    synopsis: "rulecast validate [file...]",
    summary: "Check the config (and a rules manifest) and print diagnostics",
    flags: [["file...", "A config (repos:) or a manifest (a list of rules), whatever its name"]],
  },
  {
    name: "doctor",
    tier: "basic",
    synopsis: "rulecast doctor [--ci] [--from-ref REF] [--time]",
    summary: "Compile, check the environment and hooks, dry-run every rule, size touch context",
    flags: [
      ["--ci", "Check what a CI or headless run needs; exit 2 if rulecast would run degraded. On by itself under CI"],
      ["--from-ref REF", "Also check that rulecast run --from-ref REF finds a merge base here (implies --ci)"],
      [
        "--time",
        "Run each rule that runs a tool (a command) over all its files, alone and then with every rule as a stop runs them, and compare with timeouts.verify_ms; may take minutes",
      ],
    ],
  },
  {
    name: "autoupdate",
    tier: "advanced",
    synopsis: "rulecast autoupdate [--freeze] [--repo URL]...",
    summary: "Move pinned rule repos to their latest tag",
    flags: [
      ["--freeze", "Pin the commit SHA, with the tag in a comment"],
      ["--repo URL", "Only this repo; repeatable"],
    ],
  },
  {
    name: "try-repo",
    tier: "advanced",
    synopsis: "rulecast try-repo <path|url> [RULE_ID] [--ref REV] [run flags]",
    summary: "Run a rule repo against your project without configuring it",
    flags: [["--ref REV", "The revision of a URL repo (default HEAD)"]],
    notes: exitNotes(TRY_REPO_EXIT_CODES),
  },
  {
    name: "clean",
    tier: "advanced",
    synopsis: "rulecast clean [--project]",
    summary: "Delete the cache",
    flags: [["--project", "Only this project's directory"]],
    notes: [
      "Without --project, everything in the cache home goes except the native files this version of the",
      "standalone binary loads.",
    ],
  },
  {
    name: "warm",
    tier: "advanced",
    synopsis: "rulecast warm [--detector <kind>]...",
    summary: "Build detector caches ahead of time (no built-in detector needs it yet)",
    flags: [["--detector <kind>", "Only this detector kind; repeatable"]],
  },

  {
    name: "hook",
    tier: "advanced",
    synopsis: "rulecast hook <adapter>",
    summary: "Answer an agent hook on stdin (the agent runs this, not you)",
    flags: [],
  },
]

const NAME_WIDTH = Math.max(...COMMANDS.map((command) => command.name.length))

const line = (command: CommandHelp) => `  ${command.name.padEnd(NAME_WIDTH)}  ${command.summary}`

/** `rulecast`, `rulecast help`: the basic commands, one line each, and the advanced ones by name. `all` lists those too. */
export function usage(options: { all?: boolean } = {}): string {
  const basic = COMMANDS.filter((command) => command.tier === "basic")
  const advanced = COMMANDS.filter((command) => command.tier === "advanced")
  return [
    `rulecast ${VERSION}`,
    "",
    "usage: rulecast <command> [flags]",
    "",
    ...basic.map(line),
    "",
    ...(options.all === true
      ? ["Advanced:", ...advanced.map(line), ""]
      : [`Advanced: ${advanced.map((command) => command.name).join(", ")} (rulecast help --all)`]),
    "rulecast <command> --help shows a command's flags.",
    "",
  ].join("\n")
}

/** `rulecast <command> --help`: its synopsis, what it does and each flag. Null for an unknown command. */
export function commandHelp(name: string): string | null {
  const command = COMMANDS.find((candidate) => candidate.name === name)
  if (command === undefined) return null
  const width = Math.max(0, ...command.flags.map(([flag]) => flag.length))
  return [
    command.synopsis,
    "",
    command.summary,
    ...(command.flags.length === 0
      ? []
      : ["", ...command.flags.map(([flag, text]) => `  ${flag.padEnd(width)}  ${text}`)]),
    ...(command.notes === undefined ? [] : ["", ...command.notes]),
    "",
  ].join("\n")
}
