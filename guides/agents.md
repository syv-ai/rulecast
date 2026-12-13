# Using it with your agent

## Claude Code

```text
/plugin install rulecast --marketplace syv-ai/rulecast
```

| Command | Does |
|---|---|
| `/rulecast:setup` | Sets rulecast up with you, as [Getting started](../README.md#getting-started) describes |
| `/rulecast:add-rule` | Looks back over the session for a correction or a mistake that should not happen again |
| `/rulecast:add-rule services never raise HTTPException` | Starts from the convention you name |

`add-rule` recommends the rule it would add and asks you to confirm before it drafts anything. If a catalog rule already checks it, it offers that one. Otherwise it writes the convention into your docs if no section states it, then drafts and measures the rule as [`agents/DRAFT-RULES.md`](../agents/DRAFT-RULES.md) describes. Nothing changes without your approval.

When you correct the agent on how code here should be written, it may ask once whether to add a rule for it.

The plugin's version follows the CLI's. Claude Code does not update a third-party marketplace by itself: for a new release, run `claude plugin marketplace update rulecast`, then `claude plugin update rulecast@rulecast`, and restart Claude Code.

## Pi and Codex

With a rulecast config already set up, install the bridge for your agent:

```sh
rulecast install --agent pi
rulecast install --agent codex
```

Choose the command for your agent. Both support project-shared scope only; personal
scope is rejected before fetching repositories or writing files. `rulecast init
--agent pi` or `rulecast init --agent codex` creates the config and bridge together.
Without `--agent`, init and install select detected agents, falling back to Claude
Code when none is detected. A shared `AGENTS.md` does not identify Codex.

Pi uses `.pi/settings.json` and a generated `.pi/rulecast.ts` extension. Approve the
project-local extension when Pi asks, then reload or restart Pi. Project settings
are read in the launch directory. The bridge targets Pi 1.10.0. During turn-end
verification, Escape cancels the hook child through Pi's interactive terminal-input
listener without consuming the key or replacing shortcuts. Streaming abort signals
are also honored when available, but Pi provides no streaming signal at settlement.
RPC abort prevents continuation in the host but cannot interrupt this child through
the public extension interface; verification has a 120-second timeout. Empty successful
hook output means no delivery, including when no project is configured.

Codex uses `.codex/hooks.json` and a generated shell bridge. Codex discovers trusted
project layers from the project root to the working directory, including corresponding
main-checkout layers in linked worktrees, even when worktree-local hooks exist.
Installation and init from linked worktrees are rejected before writes or repository
fetches: run them in the corresponding main-checkout directory instead. Doctor reads
that main-checkout hook source; uninstall only changes files in the requested directory.
Open `/hooks` in Codex to review and trust
the hooks: configured settings do not prove that hooks are enabled. The integration
targets Codex source 0.177.4; the installed 0.166 runtime has not verified the complete
hook metadata contract. See the [official hook documentation](https://developers.openai.com/codex/hooks).

Codex also guards native `apply_patch` calls before any file in the patch is
written. Any refused file blocks the whole call. Proposals are reconstructed in
memory and checked against their original snapshots; ambiguous, stale or
unreconstructable proposals are allowed and checked after writing. Shell commands
are checked afterward, including failed commands; arbitrary shell writes cannot
be refused beforehand. Pi remains post-write only in this increment.

Codex installation includes `$rulecast-setup` and `$rulecast-add-rule` skills in
`.agents/skills/`. The latter accepts an explicit convention or a correction from
the session. Both preserve developer approval, catalog reuse, documentation
grounding and measurement. Run `rulecast install --agent codex` again to upgrade.
Edited or foreign skills are never overwritten: move them aside after backing them
up, then reinstall. Uninstall preserves edited skills and unrelated settings.

```sh
rulecast replay codex --sessions 20
rulecast replay codex --sessions 20 --format json
```

Replay reads plain native JSONL sessions under `$CODEX_HOME/sessions` and archived
sessions, correlating successful tool results and recorded file content. It does
not use today's files as historical baselines. Unreconstructable edits are counted
as unknown; arbitrary shell edits are not replayed. LLM replay still requires
`--llm --yes`, and replay does not add to live session statistics.

### Capability mapping

This is not a claim of full parity. Issues [#51][codex-issue] and [#52][pi-issue]
remain open for upstream gaps and live validation.

| Capability | Claude Code | Codex |
|---|---|---|
| First-read guidance | Native Read | No general native read event |
| First-edit guidance and cited findings | Native | Native post-write |
| Protected writes | Write/Edit guards | Native patch batches only |
| Successful and failed shell writes | Tree comparison | Tree comparison |
| Bounded turn-end verification | Native | Stop/SubagentStop |
| Baselines, classification and ignores | Shared core | Shared core |
| Config changes and external sweeps | Shared core | Shared core |
| Unattended mode and multi-config routing | Shared core | Shared core |
| Startup, resume, clear and fork | Native | SessionStart |
| Compaction | Native reset | SessionStart compact |
| Subagent ownership and combined checks | Native | Thread-spawned agents |
| Parallel and worktree state | Per-checkout | Per-checkout; install in main |
| Setup and add-rule workflows | Plugin commands | Native skills |
| Project/personal hook scope | Both | Project only |
| Replay and statistics | Native transcripts | Native JSONL; unknowns reported |
| Authenticated CLI-backed judging | Claude print mode | Blocked upstream |

Codex thread-spawned children share the root session identity and carry native agent
metadata. Hosted-worker tool hooks omit child metadata, so child-scoped ownership
is not established for them. General shell reads have no reliable native event;
Rulecast does not infer them from command text.

`llm.provider: codex` is not registered. In the inspected 0.177.4 source, the
internal `ToolPolicy` can express an empty allowlist, but the public CLI and config
schema cannot set it. Disabling shell features or selecting a read-only sandbox
does not disable every tool, including model-driven patch tools. A provider needs
a supported no-tools contract plus disabled hooks/plugins/MCP and instructions;
`codex exec` alone does not provide that isolation. No separate API key workaround
is substituted. See [ADR 0003](../docs/adr/0003-codex-native-workflows.md).

Pi tracks native reads, but its remaining guards, native workflows, replay, personal
scope and CLI-backed judging are handled in the separate Pi follow-up. Neither
bridge silently invents missing native events. Native activation, interactive
end-to-end behavior and hosted-worker ownership remain unverified.

Use `rulecast uninstall --agent pi` or `rulecast uninstall --agent codex` to remove
Rulecast's bridge and unmodified owned workflow files.

[codex-issue]: https://github.com/syv-ai/rulecast/issues/51
[pi-issue]: https://github.com/syv-ai/rulecast/issues/52

## Other agents

rulecast ships docs written for coding agents, not for people. Paste the prompt from [Getting started](../README.md#getting-started) to yours and it sets rulecast up with you.

- [`agents/SETUP.md`](../agents/SETUP.md): your agent shows you a page of defaults from the repository, asks only what it can't tell, and writes it when you approve.
- [`agents/DRAFT-RULES.md`](../agents/DRAFT-RULES.md): give it one convention and it drafts the rule, shows you what it would flag today, and asks you to keep, edit or drop it.
- [`agents/CONVENTIONS.md`](../agents/CONVENTIONS.md): for working out your conventions up front. The agent reads the code, then interviews you one question at a time. Nothing goes into your docs that you didn't choose.

If your agent can't fetch a URL, have it run `npx @syv-ai/rulecast init --dry-run`, go through what it found with you, install rulecast, and run `rulecast init` with the flags you agree on (`rulecast init --help` lists them). Never edit hook settings by hand: `init`, `install` and `uninstall` own them.

## What the agent gets wrong

The hooks keep a local log of the findings they reported: finding ids, rule ids, files and lines, never code. `rulecast stats` reads it: which rules the agent fixes, which it keeps hitting or silencing, which never fire. Its keys are in [`agents/reference/stats.md`](../agents/reference/stats.md).

Once the log spans two weeks, `stats` also shows each rule's weekly rate and the files it keeps firing on. To keep 26 weeks of per-week counts, set `stats.weekly_summary: true` (or `rulecast init --weekly-summary`). `rulecast clean --project` deletes the log, with the rest of this project's cache; `rulecast clean` deletes the whole cache, fetched rule repos included.

### Reading the trend

To decide whether a rule is working, look at:

- **The in-session counts.** A high `fixed`, a `medianTurnsToFix` of 0 or 1 and a low `repeatRate` mean the finding and its doc section get the agent to fix the code. This is the main sign. An agent starts each session with no memory of the last, so a rule that works can keep firing at a flat rate: it catches the mistake each time, and the agent fixes it each time.
- **`firedPer100Runs` over the weeks, for a rule with `enoughFindings`.** A rate that falls while `runs` holds steady means agents make the mistake less often in the files the rule checks. That usually means the codebase has fewer examples of the wrong pattern left to copy, or the convention reached the agent some other way. A rate that falls only because `runs` fell means nothing.
- **`recurringFiles`.** A file where the rule fires in session after session. Either it holds code the agent keeps copying (often an old example of the wrong pattern, which the rule does not count, because findings that were already there are never logged), or the rule is wrong for that file. Open the file. Changing the rule's `exclude` is your call.

What the trend cannot tell you:

- **Why the rate changed.** There is no control group. A change of model, a new section in the agent's instructions, different work (other files, other kinds of task) or an edit to the rule itself all move the rate. The log does not record rule versions: check `git log -p .rulecast-config.yaml` for edits to the rule.
- **More than the log holds, unless the summary is on.** With `stats.weekly_summary` off, the trend reaches back only to the log's first record: about a week for a busy loop.
- **Anything about rules with too few findings:** under 10 in the window (`enoughFindings: false`), or a week with under 20 checks (`firedPer100Runs: null`).
- **Sessions on other machines.** The log is per machine and per checkout. Each worktree has its own; `rulecast stats --worktrees '*'` reads them all together, and a glob such as `--worktrees 'w2-*'` picks some. Worktrees removed since are included while their logs are in rulecast's cache, wherever they were.
- **Exact counts at the edges.** A session that runs past Sunday midnight UTC counts in both weeks, and a finding still open when the log drops old records can be counted as fired twice. A file's recurring count can be off by one for the same reason.
