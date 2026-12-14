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

Choose the command for your agent. Both support project-shared and user-wide
personal scope (`--scope personal`). Pi personal scope honors
`PI_CODING_AGENT_DIR`, otherwise `~/.pi/agent`; Codex honors `CODEX_HOME`, otherwise
`~/.codex`. Personal bridges affect sessions in every project for that user, not
just this checkout. Neither uses `settings.local.json`. `rulecast init --agent pi`
or `rulecast init --agent codex` creates the config and bridge together.
Without `--agent`, init and install select detected agents, falling back to Claude
Code when none is detected. A shared `AGENTS.md` does not identify Codex.

Pi uses `.pi/settings.json` and a generated `.pi/rulecast.ts` extension. Approve the
project-local extension when Pi asks, then reload or restart Pi. Project settings
are read in the launch directory. Project and personal installations coordinate
so only one bridge handles each native event; CLI lookup follows the session's
working directory, not the extension's installation directory. The bridge targets
Pi 1.10.0. During turn-end
verification, Escape cancels the hook child through Pi's interactive terminal-input
listener without consuming the key or replacing shortcuts. Streaming abort signals
are also honored when available, but Pi provides no streaming signal at settlement.
RPC abort prevents continuation in the host but cannot interrupt this child through
the public extension interface; verification has a 120-second timeout. Empty successful
hook output means no delivery, including when no project is configured.

Codex shared scope uses `.codex/hooks.json` and a generated shell bridge. Personal
scope writes `hooks.json` and the bridge under the resolved native user directory;
CLI lookup follows the session working directory. Codex discovers trusted project
layers from the project root to the working directory, including corresponding
main-checkout layers in linked worktrees, even when worktree-local hooks exist.
Shared install/init from linked worktrees are rejected before writes or repository
fetches: run them in the corresponding main-checkout directory instead. Personal
installation is allowed from linked worktrees. Doctor resolves the native hook
source for the requested scope; uninstall only changes that scope's owned files.

Known shared/personal overlaps in the current project, ancestor layers and linked
worktrees are rejected before installation changes anything. Remove the other
scope explicitly first. This is not a user-wide inventory of every other project:
check other projects before enabling a personal bridge. Foreign hooks, settings
and edited owned files are preserved. See [ADR 0007][codex-scope-adr].

Open `/hooks` in Codex to review and trust the hooks. Native folder trust and hook
activation remain manual; configured settings do not prove hooks are enabled.
The integration targets the official Codex 0.177.4 runtime; older 0.166 runtimes
are not evidence for this contract. See the
[official hook documentation](https://developers.openai.com/codex/hooks).

Codex also guards native `apply_patch` calls before any file in the patch is
written. Any refused file blocks the whole call. Proposals are reconstructed in
memory and checked against their original snapshots; ambiguous, stale or
unreconstructable proposals are allowed and checked after writing. Shell commands
are checked afterward, including failed commands; arbitrary shell writes cannot
be refused beforehand. Pi guards native `write` and complete `edit` batches before
mutation, including supported fuzzy edits and line-ending handling. It applies
the same snapshot validation and conservative allow/postcheck policy.

Codex shared installation includes `$rulecast-setup` and `$rulecast-add-rule`
skills in `.agents/skills/`. These skills remain project-only; a personal bridge
does not install user-wide workflows. The latter accepts an explicit convention or a correction from
the session. Both preserve developer approval, catalog reuse, documentation
grounding and measurement. Repeat the installation command with the same scope
to upgrade.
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

This is not a claim of full parity. Closed issues [#51][codex-issue] and [#52][pi-issue]
track the delivered integrations; the Codex #103 and Pi #105 follow-ups are merged.
Native validation and accepted scope are recorded in
[#104](https://github.com/syv-ai/rulecast/issues/104). Read-time guidance, complete child attribution and immediate RPC settlement cancellation are optional parity features, not requirements for edit-based enforcement.

| Capability | Claude Code | Codex | Pi |
|---|---|---|---|
| First-read guidance | Read | No general read event | Read |
| Edit findings and cited docs | Native | PostToolUse | tool_result |
| Protected writes | Write/Edit | Patch batches | Write/edit batches |
| Shell writes, including failures | Shared tree checks | Shared | Shared |
| Bounded turn-end verification | Native | Stop/SubagentStop | Settlement |
| Baselines, classification, ignores | Shared core | Shared | Shared |
| Config changes and external sweeps | Shared core | Shared | Shared |
| Unattended and multi-config routing | Shared core | Shared | Shared |
| Startup, resume, clear, fork | Native | SessionStart | session_start |
| Compaction | Reset | compact source | session_compact |
| Reload and session replacement | Host lifecycle | Fresh processes | Native cleanup |
| Subagent ownership/combined checks | Native | Thread-spawned | Upstream gap |
| Parallel/worktree state | Per-checkout | Main hook source | Per-checkout |
| Setup/add-rule | Plugin | Skills | Skills |
| Project/personal scope | Both | Both (skills project-only) | Both |
| Replay and statistics | Transcripts | JSONL | JSONL trees |
| Native-authenticated judging | Print mode | Native CLI, read-only sandbox | Atomic isolated SDK worker |

Codex thread-spawned children share the root session identity and carry native agent
metadata. Hosted-worker tool hooks omit child metadata, so child-scoped ownership
is not established for them. General shell reads have no reliable native event;
Rulecast does not infer them from command text.

Codex judging is available with `llm.provider: codex` on the official Codex CLI
0.177.4 or newer. Select an exact model ID supported by the native CLI; Claude
aliases such as `haiku` are not model IDs. The provider makes one `codex exec`
request in a disposable working directory, uses Codex's read-only sandbox, and
requires a completed turn and valid structured findings. Native login remains
owned by Codex; Rulecast does not read or copy credentials. The public CLI does
not provide a strict no-tools guarantee, so read-only judging can still use model
tools and is not suitable where tools must be prohibited. `--ignore-user-config`
excludes user configuration, so provider-specific custom profiles are unsupported;
use the standard native Codex login. See [ADR 0008](../docs/adr/0008-codex-native-judging.md).

### Pi workflows and SDK-backed judging

Pi discovers `/skill:rulecast-setup` and `/skill:rulecast-add-rule` from installed
project or personal skills. They reuse the same developer approval, session
correction, catalog, grounding and measurement workflow as Claude Code. Upgrades
and removal use the same protected-file ownership rules as Codex.

Enable model checks only after approving their cost and choosing an exact native
model identifier, not a Claude alias such as `haiku`:

```yaml
llm:
  provider: pi
  model: your-provider/your-model
```

Use an explicit `provider/model` available in your native Pi installation;
unqualified names are rejected and model IDs may contain slashes. One disposable
Node worker loads the installed public Pi SDK. Public `ModelRuntime` resolves the
exact, case-sensitive provider and complete model ID, then passes that same model
object into the session before receiving a prompt. There is no CLI model-table
preflight, second resolution or fuzzy fallback. Missing models fail without
inference. Relative or tilde `PI_CODING_AGENT_DIR` values retain their original
cwd/HOME meaning in the disposable directory.

Native authentication and provider billing remain SDK-owned, including
subscription-backed providers where configured. Rulecast never reads, copies or
exports credentials and does not require another API key or install Pi.
Extension-only providers are unavailable because the worker discovers no
extensions. The public `LlmProvider` interface is unchanged.

The judge requires the installed public Pi package at least 1.10.0 and external
Node at least 22.19.0; Rulecast itself still supports Node 20. If `pi` on PATH is a
custom launcher, set `RULECAST_PI_CLI` to the installed public package's
`dist/bundle/cli.js`. Wrappers fail closed. The worker imports only the verified
package's public root SDK export, not private resolver modules.

Each invocation supplies empty tools/custom tools, an empty resource loader and
extension runtime, an in-memory session and in-memory settings. No skills, prompt
templates, themes, context documents, global SYSTEM.md/APPEND_SYSTEM.md, extensions
or MCP are inherited. A replacement system prompt, no appended prompts and disabled
prompt expansion prevent instruction discovery. Native retry, compaction and cache
warming are disabled. The former CLI `--offline` isolation now uses public SDK
`allowModelNetwork: false`: startup model networking is disabled, but the approved
inference request is allowed. Only successful settled final assistant text is
parsed; tool-use, errors, aborts, length-limited and incomplete results fail
visibly. Cancellation and verification deadlines terminate and reap the child
before cleanup. Pre-commit still skips LLM rules unless `--llm` is requested.
See [ADR 0006](../docs/adr/0006-pi-atomic-sdk-judging.md).

```sh
rulecast replay pi --sessions 20
rulecast replay pi --session-dir /path/to/sessions --format json
```

Pi replay reads plain JSONL version 2 or 3 and follows the last persisted leaf's
ancestry, excluding abandoned branches. Forks are independent sessions, not
subagents. Session storage comes from `--session-dir`, the native
`PI_CODING_AGENT_SESSION_DIR`, project/global `sessionDir`, or the native encoded
working-directory location. Only exact matching project sessions count toward the
limit. Complete recorded reads seed baselines; unknown overwrites are not treated
as new files. Native path aliases are normalized lexically, without reading
historical source from today's disk. Failed mutations invalidate their recorded
baseline so later edits cannot be judged against stale content. Shell edits and
incomplete/failed tool calls are not reconstructed.

Pi's public lifecycle does not establish portable general subagent ownership.
Custom launcher extensions are not a substitute. RPC settlement cancellation
retains the limitation above. Codex judging has no public empty-tool allowlist;
general read events and hosted-worker child tool metadata also remain upstream
limitations. They are accepted limitations of edit-based enforcement, not claims that missing native events have been implemented. See
[ADR 0004][pi-adr] and [ADR 0008](../docs/adr/0008-codex-native-judging.md).

### Native validation without paid requests

Opt-in native smoke tests use actual installed Rulecast bridges and published host
processes against ephemeral loopback-only fake model backends. They isolate HOME,
CODEX_HOME, PI_CODING_AGENT_DIR and RULECAST_HOME, use synthetic keys and files,
and clean up children and fixtures. They neither install hosts globally nor read
live sessions or credentials. Ordinary native trust review is exercised through a
PTY before Codex `exec`; no hook-trust bypass or handwritten trust database is used.

Five cases verified with official Codex 0.177.4: shared and personal whole-patch refusal,
unchanged files after refusal, the default one-refusal retry budget, successful
patch findings with cited documentation, failed-shell mutation findings, Stop
continuation with an actual fix, and native thread-child verification ownership.
After joining, root verification catches combined root and unresolved child
changes and fixes both. Project skills are discovered and read, then an
explicitly approved synthetic configuration is written through native tools.
This does not establish hosted-worker ownership or every combined-change case.

Seven Pi 1.10.0 real-host cases verify print/RPC/interactive enforcement and
settlement fixes, refusal budgets, discovered workflows and approved writes, plus
the actual public SDK provider with no executable tools or inherited discovery
sentinel. Neither host's loopback validation verifies real OAuth or provider
billing, nor does it claim paid-model behavior or full parity.

A separate Codex native-auth smoke test makes one model request. It skips unless
explicitly enabled and supplied with absolute paths to the official CLI and native
CODEX_HOME, plus an exact model ID. Approve the possible provider charge before
opting in with `RULECAST_CODEX_PAID_SMOKE=1`. Native ChatGPT authentication was verified with the available `gpt-5.6-luna` model.

Pi real-auth validation separately verified the isolated judge and the public SDK print, RPC and interactive PTY mode implementations using `openai-codex/gpt-5.6-luna`. The mode test requires `RULECAST_PI_PAID_SMOKE=1`, an explicit `RULECAST_NATIVE_PI_AUTH_PATH` and `RULECAST_NATIVE_PI_MODEL`. Only the SDK reads the referenced native auth store; resources, settings, session and working directories remain disposable, with no credential copying. The three mode cases each made one prompt. These are public SDK mode tests, not an authenticated rerun of ordinary CLI bootstrap; the latter’s enforcement and startup paths are covered by the separate loopback tests. Neither successful authentication nor model-reported usage is a billing receipt.

Prerequisites: build dependencies, Git, Python 3 with PTY support, Node, and the
published host executable/package already available locally. Use an official
Codex 0.177.4 release binary, not a custom launcher or the PATH-installed 0.166.
`RULECAST_NATIVE_CODEX` must be its absolute path. For Pi, provide the published
1.10.0 `dist/bundle/cli.js` entry. From the repository root:

```sh
pnpm build
RULECAST_NATIVE_SMOKE=1 RULECAST_NATIVE_HOST=codex \
  RULECAST_NATIVE_CODEX=/absolute/path/to/codex \
  pnpm vitest run test/native/codex-host-smoke.test.ts
RULECAST_NATIVE_SMOKE=1 RULECAST_NATIVE_HOST=pi \
  RULECAST_NATIVE_PI_ENTRY=/absolute/path/to/dist/bundle/cli.js \
  pnpm vitest run test/native/host-smoke.test.ts
```

Tests skip by default. Explicit opt-in with a missing or unsupported prerequisite
fails visibly; a prerequisite check alone never counts as native enforcement.

[pi-adr]: ../docs/adr/0004-pi-native-workflows-and-judging.md
[codex-scope-adr]: ../docs/adr/0007-codex-personal-hook-ownership.md

Use `rulecast uninstall --agent pi` or `rulecast uninstall --agent codex` to remove
Rulecast's shared bridge and unmodified owned workflow files. Add `--scope personal`
to remove a personal bridge; removal does not silently change the other scope.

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
