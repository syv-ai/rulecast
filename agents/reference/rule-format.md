# rulecast rule format

Rules and settings live in `.rulecast-config.yaml` at the project root. Keys are snake_case. `rulecast validate` checks the file.

Relative links in this file resolve against this file's own URL.

```yaml
exclude: ^vendor/
repos:
  - repo: https://github.com/syv-ai/rulecast
    rev: v0.22.0
    rules:
      - id: loop-safety/no-skipped-tests-python
        context: ["@AGENTS.md#tests"]
  - repo: local
    rules:
      - id: api/no-client-in-components
        name: Components never call the API client
        files: ^frontend/src/components/
        types: [tsx]
        exclude: \.test\.tsx$
        detect:
          regex:
            pattern: 'from "@/client"'
        message: "{{file}}:{{line}} imports the API client. Use the feature's query hook."
        context:
          - "@docs/api-access.md#frontend-data-flow"
```

## Top-level keys

| Key | Default | Meaning |
|---|---|---|
| `repos` | required | Repo entries (below) |
| `minimum_rulecast_version` | none | `X.Y.Z`: older rulecast versions reject the config |
| `files` | `""` | Regex every rule's files must also match |
| `exclude` | `^$` | Regex no rule's files may match |
| `default_stages` | none | Stages for rules without `stages` |
| `conventions` | none | Where new conventions are written: a file, or a folder of files by area, relative to this config. A config without one uses the nearest config above that names one; `rulecast list` shows which. It may not exist yet (a warning) |
| `review_docs` | `[]` | Docs `rulecast review` mines for conventions besides where they usually live (`AGENTS.md` or `CLAUDE.md`, a contributing guide, the README at a config's root, decision records under `adr/` or `decisions/`): files or folders, relative to this config. The `conventions` doc is never mined, even when listed |
| `not_checked` | `[]` | Conventions considered and left without a rule: a list of `{ context: "@docs/x.md#section", reason: "…" }`. `rulecast list` shows them, so a later session does not propose the rule again. `context` is checked like a rule's, but every problem with an entry is a warning: a missing file or section, a misspelt key or a missing `reason`. `validate`, `doctor` and `list` say it, `validate` still exits 0, and the entry is ignored while the rest of the config loads |
| `context.mode` | `inject` | Default reference mode: `inject` or `read` |
| `context.max_bytes` | `32768` | A larger reference is delivered as `read` |
| `max_matches_per_rule` | `10` | Findings shown per rule |
| `max_file_bytes` | `1048576` | A larger file is skipped by the in-process detectors (`regex`, `path`, `ast-grep`) on edit and guard, where an agent is waiting. `verify` always runs |
| `timeouts.edit_deadline_ms` | `350` | Detection deadline after an edit. A detector still running then is dropped for that edit: the agent gets what finished, and the dropped rules that have the `verify` stage run again when it stops |
| `timeouts.verify_ms` | `60000` | Detection timeout when an agent stops and in `rulecast run`. After raising it, run `rulecast install` where sessions start: the stop hooks' timeout follows the largest `verify_ms` of the configs they serve |
| `subagent_projects` | `include` | Whether the main agent's shell calls and stop also check this project when only its subagents worked in it, as in a subagent's own worktree. `exclude` leaves it to the subagents' own hooks |
| `subagent_docs` | `true` | Whether a subagent starting in this project is handed the paths of its convention docs: the `conventions` file or folder and the files its local rules cite, at most 8, never their content. `false` hands nothing |
| `stop_gate.max_blocks` | `1` | Stops blocked per agent per user prompt. A subagent's hand-back (Claude Code's auto mode) is blocked at most once, whatever this says ([below](#unattended-mode)) |
| `mode` | none | `attended` or `unattended`: whether a person answers the agent. `RULECAST_MODE` overrides it, and it overrides CI detection ([below](#unattended-mode)) |
| `unattended.max_blocks` | `10` | Stops blocked per agent per prompt in unattended mode, instead of `stop_gate.max_blocks`. Claude Code lets at most 8 blocks in a row through without a tool call in between ([below](#unattended-mode)) |
| `unattended.escalate` | `[]` | Ids of `warning` rules that are `error` in unattended mode |
| `refuse_gate.max_refusals` | `1` | Writes a `refuse_write` rule may refuse per file per session |
| `llm.model` | none | The model for `llm` rules that name none. Set only when the developer has agreed to llm rules |
| `llm.provider` | `claude-code` | What runs `llm` rules: one of the [providers](detectors.md#llm) |
| `llm.base_url` | none | The provider's URL, for `anthropic` and `openai-compatible` ([providers](detectors.md#llm)) |
| `llm.api_key_env` | `ANTHROPIC_API_KEY` | The environment variable that holds the API key, for `anthropic` and `openai-compatible` |
| `llm.max_files_per_verify` | `10` | Files an `llm` rule judges per verify, most recently edited first; the rest are named in a warning, which at an agent's stop goes to the debug log, and `rulecast doctor` says how often that happened |
| `stats.weekly_summary` | `false` | Keep 26 weeks of per-week counts for `rulecast stats` beside this config's findings log. Applies to this config's log only |

## Several configs

A repository can hold any number of `.rulecast-config.yaml` files: one at the top, one per package, or both. Each one is a project:

- `files`, `exclude` and every path a rule names are relative to the config's own directory.
- Every config above a file applies to it, each on its own: its rules, its state and its findings. Nothing is merged, and a config cannot change a rule from a config above it. To keep a rule from the top config out of a package, add `exclude` on that rule in the top config.
- Agent hooks route each file to the configs above it, wherever the session was started. A worktree inside its own repository stops that: from `<repo>/.claude/worktrees/x`, the config at `<repo>` is the main checkout's and does not apply, while configs above `<repo>` do. A submodule or another repository nested in a directory still gets the configs above it, and so do worktrees below a bare repository's directory (`proj/.git` naming `./.bare`). The agent sees paths relative to its own working directory.
- A shell call or a stop goes to the configs above where the agent is and the projects it worked in before: those of files it edited, and those where its shell commands changed files. Reading a file is not working in its project. A subagent's also goes to the configs the session start found below where it is, except in another checkout of the repository, and never to another agent's projects. The main agent's also goes to the projects only its subagents worked in, unless their config sets `subagent_projects: exclude`.
- In a git repository, `rulecast run` and `rulecast fix` choose the files in the directory they were started in and below it (with `--files`, the files named), and check each file against every config above it. Each project uses its own committed baseline, state and mode. A `RULE_ID` runs in the projects that define it, and is an error only when none does. With `--session`, and outside a git repository, only the nearest config above the directory runs. How the output combines the projects is in [output.md](output.md#several-projects).
- Commands about one project, such as `list`, `stats`, `doctor`, `baseline` and `test`, act on the nearest config at or above the current directory.

## Repo entries

- `repo`: a git URL, or `local` for rules written in this file.
- `rev`: required for a URL, not allowed for `local`. A tag or a full commit SHA; `rulecast autoupdate` moves it to the latest tag.
- `rules`: for a URL, entries that select rules from the repo's `.rulecast-rules.yaml` by `id` and may override any other key. For `local`, complete rules.

## Rule keys

| Key | Required | Meaning |
|---|---|---|
| `id` | yes | `[a-z0-9-]+(/[a-z0-9-]+)*`, unique within its repo |
| `alias` | no | A second name, unique across the config, so one repo rule can be selected twice with different overrides. Findings use it |
| `name` | for `local` and published rules | Short title |
| `description` | no | Longer text, shown by `rulecast list --catalog` |
| `files` | no, default `""` | Regex searched in the repo-relative path (forward slashes, not anchored: add `^` and `$` yourself) |
| `exclude` | no, default `^$` | Regex: matching files are skipped |
| `types` | no, default `[file]` | The file has every one of these type tags |
| `types_or` | no | The file has at least one of these |
| `exclude_types` | no | The file has none of these |
| `stages` | no | Subset of `touch`, `edit`, `verify` (below) |
| `severity` | no, default `error` | `error` blocks the agent's stop and fails `rulecast run`; `warning` is delivered and never blocks; `candidate` delivers nothing and is only backtested ([below](#candidate-rules)) |
| `escalate` | no, default `false` | `true`: `error` in [unattended mode](#unattended-mode), whatever `severity` says. The same as listing the id in `unattended.escalate`. A catalog rule's `escalate: true` is turned off with `escalate: false` on its entry |
| `scope` | no, default `instance` | Whether the convention belongs to the matched token or to the node around it, or, with `removed`, whether a file lost matches (below) |
| `refuse_write` | no, default `false` | Refuse an edit-tool write when this rule fires on what the agent is writing; catch a shell write right after it (below). `unattended`: only in [unattended mode](#unattended-mode). After adding the first such rule, run `rulecast install` where sessions start: the hook that refuses writes is registered only where a config needs it |
| `enabled` | no, default `true` | `false` switches the rule off without deleting it; works as an override on a catalog rule (below) |
| `expect` | no | `quiet`: the rule guards code that holds today and is meant never to fire. `rulecast doctor` reads the findings log and lists each rule that ran and never fired, with how many times, on how many files and since when. For a rule marked `quiet` that line is `ok`, and a finding of it is said as `info`. A rule whose `files` matches no file is a warning, since a pattern left stale by a rename looks exactly like that; marked `quiet`, it is `info` while the findings log shows it never ran on a file the pattern takes now, and the line says since when it never matched. One that ran on such files before stays a warning. Runs on files the pattern doesn't take, as before `files` was narrowed, don't count. Once such runs rotate out of the log into the weekly summary, which keeps no list of the files a rule ran on, they count again, and the line is a warning. Needs `detect` |
| `detect` | unless `stages: [touch]` or `enforced_by` | One detector, `{ <kind>: <config> }`: see [detectors.md](detectors.md) |
| `enforced_by` | no | What enforces the convention when no rulecast detector does: `external` (a check another tool runs) or `structure` (an API or type that makes the mistake impossible). Replaces `detect` (below) |
| `fix` | no; inside `detect.regex` or `detect.ast-grep` | The replacement `rulecast fix` writes over each match (below). No other detector takes one |
| `message` | with `detect` | Template with `{{file}}`, `{{line}}`, `{{column}}`, `{{text}}`, `{{rule}}` and the detector's captures; a removed rule also has `{{removed}}` and `{{baseline}}` (below) |
| `context` | for touch rules | References delivered with the rule (below) |
| `context_by_rule` | no; `command` rules | References delivered only with the findings of one lint rule, keyed by its id exactly as `{{ruleId}}` shows it (below) |
| `examples` | no | Code the rule must flag and must not, run by `rulecast test` and `rulecast audit` (below) |
| `provenance` | no | The correction the rule came from, and why no higher layer of the ladder holds it (below) |
| `minimum_rulecast_version` | no | `X.Y.Z`, for rules published in rule repos. Read before the rest of the rule, so an older rulecast says to upgrade rather than rejecting a key it does not know |

A rule applies to a file when the top-level `files` and `exclude`, the rule's `files` and `exclude`, and its type keys all match.

### Instance and container rules

rulecast only reports what the agent's own edit caused; everything else is summarised as pre-existing
and never blocks. `scope` says how it decides.

`instance`, the default, calls a finding new when the agent's edit touched the lines the detector
matched. That is right when the convention is about a token: a `crud.` call in a route is a violation
at the line it sits on, and an edit that adds one is an edit that touched it.

`container` calls a finding new when the node the match spans was *not already violating the rule*
before the agent started. Use it when the convention is a property of the enclosing function or
component:

```yaml
- id: python/slim-routes
  files: '(^|/)routes/.*\.py$'
  scope: container
  detect:
    ast-grep:
      language: python
      rule: { kind: function_definition, has: { kind: if_statement, stopBy: end } }
  message: "{{file}}:{{line}} has branching in a route. Move the decision into a service."
```

Without `scope: container` this rule would fire on every edit anywhere inside a long route, because
the match is the whole function and so overlaps every change in it.

Two things to know before reaching for it:

- **A second violation added to an already-violating container is pre-existing.** The rule is about
  the container, and the container was already broken. If you want every added occurrence reported,
  the convention is really about the token — use `instance`.
- **It needs a baseline to compare against.** Where rulecast has none for a file — the file was
  changed outside the agent's tools, or is over `max_file_bytes` — a `container` rule falls back to
  `instance`. An `llm` rule always does: measuring its baseline would mean a second model call every
  time the agent opens a file.

### Removed rules

`scope: removed` turns the question round. A match is something the code should *keep*, such as
an assertion in a test, and the finding is a file that has fewer matches than it had at its
baseline:

```yaml
- id: tests/keep-assertions
  files: '(^|/)tests/.*\.py$'
  scope: removed
  detect:
    ast-grep:
      language: python
      rule: { kind: assert_statement }
  message: "{{file}}:{{line}} removes assertions ({{removed}} of {{baseline}} removed). Put them back, or, if you combined them on purpose, keep that and say so in your report."
```

There is one finding per file, always new. It sits on the first line the change touched (the
file's last line, for a deletion at its end). The message says how many went with `{{removed}}`
and how many the file had at its baseline with `{{baseline}}`, so the example above reads
`2 of 5 removed`. Its `{{text}}` is always `removed`: deleting one more match is the same finding,
not a new one, so an unattended run that keeps deleting is blocked at most twice for it, like any
other finding (see [Unattended mode](#unattended-mode)). A match by itself is never a finding, and adding, moving or rewriting matches is
nothing as long as the count does not drop. The count is compared when the agent stops and in
`rulecast run`, not after each edit: an edit may cut an assertion that the next edit pastes
somewhere else. Matches on a
line with a `rulecast-ignore` still count, and the finding is not on a matched line, so an ignore
comment does not silence it; use `enabled: false` or `exclude`.

What it needs:

- **A baseline.** In an agent session that is the file as the agent first read it, or the session's
  start commit. A file the agent changed before it read it, with its shell, keeps the start commit
  as its baseline: the read comes after the change. `rulecast run --from-ref`
  counts against the merge base, and a staged run against `HEAD`. `rulecast run --files` and
  `--all-files` have no baseline, and a removed rule reports nothing there.
- **A detector that reads the content it is handed and reports each match in it:** `regex` or
  `ast-grep`. Not `path`, whose match is the whole file, and not `command` or `llm`.
- **`edit` among its stages,** which is the default for both. A session's baseline is taken when the
  agent opens a file, by the edit-stage rules. It cannot be combined with `refuse_write` or `fix`:
  the matches are what the rule keeps.
- **A file that still exists.** A deleted file has nothing to count and is not reported. Nor is a
  renamed one (`git mv`): it is a deleted file and a new one, and the new path has no baseline.

It counts, so it cannot tell which match went: deleting one assertion and adding an unrelated one
leaves the count where it was. Nor can it tell a deletion from a consolidation: three asserts
folded into one parametrized test, or several `expect`s into one `toEqual`, lower the count and are
reported. Say so in the rule's message, so the agent keeps a deliberate consolidation and mentions
it in its report rather than undoing it. A file over `max_file_bytes` is not counted. Only projects with a
removed or container rule pay for the baseline measurement.

`examples` on a removed rule show what it counts: a `bad` example has at least one match, which
deleting would report, and a `good` one has none. `rulecast test --against` does not count a
removed rule: its matches are what a file keeps, not violations.

### Turning a rule or a finding off

- **A whole rule:** `enabled: false`. Under a rule repo, an entry `- id: <rule>` with `enabled: false` switches a catalog rule off and keeps the entry, so re-enabling it is one line.
- **One finding:** a comment on the matched line or the line above it, in the file's own comment syntax:

  ```python
  except Exception:
      # rulecast-ignore: backend/no-silent-except best-effort cache cleanup
      pass
  ```

  The id is the one the finding shows. **The reason is required**: an ignore without one suppresses nothing and is reported. Ignores are counted under `rulecast run --all-files --summary` and listed by `--format json`. An agent adds one only when the developer agrees the finding is wrong. An ignore added during an agent session, or a change to `.rulecast-config.yaml`, is reported to the developer when the agent stops, so an agent cannot quietly edit its way past a rule.

### Candidate rules

`severity: candidate` is the first step of the ladder `candidate`, `warning`, `error` (progressive delivery: a dark launch, then advisory, then blocking). A candidate is compiled and kept with its stages, detector and examples, so promoting it is one word, but it delivers nothing: no edit, stop, guard, touch, `run`, commit-msg, CI or baseline path selects it, and `rulecast run <id>` is a usage error. What it would have done is still measured:

- `rulecast test <id>` runs its examples, and `rulecast audit` proves it;
- `rulecast test <id> --history` backtests it over recent commits, with the count the rule would report as a `warning`;
- `rulecast review` proposes promoting it to `warning` once audit proves it.

`rulecast stats` leaves candidates out of the rules that never fired or never ran, since they never run in a session. A candidate needs a detector (`detect`): a touch, external or structure rule has nothing to backtest. It cannot escalate or refuse a write, since it delivers nothing: `escalate: true`, `refuse_write` or a listing in `unattended.escalate` on a candidate fails to compile. A catalog rule that sets `escalate: true`, turned into a candidate by an override on its entry, needs `escalate: false` on that entry as well.

### Refusing a write

`severity` decides how loud a finding is after the fact: `error` blocks the agent's stop, `warning`
never blocks. `refuse_write` is a different axis — it refuses the edit itself, before the file
changes, and the agent is shown the rule's message and the section it cites instead of a result.

```yaml
- id: codegen/no-edit-client
  files: '^src/client/'
  detect:
    path: {}
  refuse_write: true
  message: "{{file}} is generated from openapi.yaml. Edit the schema and run `pnpm codegen`."
```

Use it where the right answer is "not this file, not this way" — generated code, a vendored
directory, a secret that must not be committed — rather than for anything the agent could fix after
writing it. Three things it does not do, all deliberate:

- **It only fires on what the agent is writing.** The same violation already in the file, on a line
  the edit does not touch, is reported after the write as usual. A rule that fires on an absence
  ("every service needs a docstring") can never refuse, because the evidence is not in the new text.
- **It gives up rather than guess.** If the edit cannot be applied exactly as the tool describes it
  — `old_string` missing, or appearing twice without `replace_all` — the write goes ahead.
- **It refuses once per file per session** (`refuse_gate.max_refusals`), so a rule cannot trap an
  agent that has no way to satisfy it.

**A write made with the shell is caught right after it, not refused.** Nothing can know what a
command such as `sed -i` will write before it runs. So rulecast compares the working tree before and
after the command: a `refuse_write` finding in a file the command changed is told to the agent at
once, with how to revert it (`git checkout HEAD -- <file>`, or "undo only your change" when the file had
uncommitted work before the session). Stop is blocked while the finding is new, whatever the rule's
severity, and the developer is told which file the agent changed.

The hook that refuses a write runs before every edit, so `rulecast install` registers it only where a config a session reaches has a `refuse_write` rule. After adding the first one, run `rulecast install` where sessions start; `rulecast add` and `rulecast doctor` say when it is missing.

`refuse_write` needs a detector that can judge content it is handed: `regex`, `path` or `ast-grep`, and `edit` among the rule's stages.
`command` and `llm` hand a path to another program, which would read the file as it still
is, so `rulecast validate` rejects them.

`refuse_write: unattended` refuses only in [unattended mode](#unattended-mode), and is an ordinary
rule otherwise. Use it for a write a developer could make on purpose, but a loop with nobody
watching should not. Its requirements are the same as for `true`.

### Unattended mode

The stop gate assumes someone is in the loop. When the agent stops with new `error` findings, the
gate holds the stop: the agent is given the findings and a turn to fix them. That happens once per user prompt
(`stop_gate.max_blocks`). After that the findings go to the developer as a message. Each finding is
given to the agent once: a later stop that finds it again, in a file unchanged since, does not hold
the stop for it. Such findings are listed in one line when that list changes, and after that only
counted, by rule, at a stop that blocks for something new; when some of them are fixed, that is said
once. A finding that is fixed and comes back, or that is still there
after its file changed, counts as new. A goal loop
(Claude Code's `/goal`), `claude -p`, a scheduled task or a CI job sends one prompt and has nobody
reading messages, so it gets one block per run. After that enforcement quietly ends.

In unattended mode:

- **The stop gate blocks every stop with new error findings, up to `unattended.max_blocks`** (10)
  per prompt.
- **A finding that has blocked two stops no longer blocks.** It is reported instead, so a false
  positive, with nobody to overrule it, cannot use up the budget. A finding is the same finding when
  its rule, its file and the text it matched are the same, wherever the line has moved. When the
  text tells nothing apart (a redacted secret, a whole-file finding from `output: exit`), the tool's rule id,
  message and line are compared too. A `refuse_write` finding in a protected file the agent changed
  with its shell is the exception: it keeps blocking until the change is reverted.
- **When nothing is left that may block, the agent is held once more, to report.** This happens when
  the budget is spent, or when every remaining finding has blocked twice. The agent is given the
  findings and told to record each one as unresolved in its final report, or in the run's decisions
  file if it keeps one, and then finish. This happens once per prompt. A later stop is let through
  with the findings in a message, as in attended mode.

Claude Code has a limit of its own: a stop hook may continue the turn at most 8 times in a row
without the agent calling a tool in between (`CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`). Past it the stop
goes through. An agent that fixes findings calls tools, which starts the count again, so the limit
matters only to an agent that keeps stopping without changing anything. rulecast's own rules keep
that short: a finding stops blocking after two blocks, and the report follows. A refused write
changed with the shell blocks until it is reverted, so with `unattended.max_blocks` above 7 such a
run can reach Claude Code's limit before rulecast's report. Other Stop hooks count towards the same
limit.

In Claude Code's auto mode a subagent ends by handing its report back to the main agent, and a
block at its stop comes too late to keep it working. rulecast checks the subagent at the hand-back
instead, and refuses it with the findings. Claude Code tries the hand-back again only a few times
before the report is lost (four refusals in a row lost it in a recorded run), so a hand-back is
refused at most once, and unattended once more to report, whatever `max_blocks` says. The main
agent's stop checks the subagent's files as well.
- **A block tells the agent that nobody is there to ask.** If it believes a finding is wrong, it
  leaves the code, records the finding and its reason in the decisions file or final report, and
  carries on. In attended mode it would say so to the developer.
- **A `rulecast-ignore` does not silence a finding on a line the agent changed during the run,
  whoever wrote the comment.** Ignores on code the run did not touch keep working. The finding is
  judged like any other: it blocks, and is reported if it keeps blocking. That includes an edit to
  code under a comment that was already there: the comment was agreed to for the code as it was.
  The developer is still told about an ignore on changed code. A `refuse_write` rule works the same
  way: an ignore does not stop the refusal of a line the write changes, while a write that only
  restates a line, or an edit that carries it as context, does not change it.
- **Rules can be stricter.** `unattended.escalate` makes named `warning` rules errors, as does
  `escalate: true` on the rule itself, and `refuse_write: unattended` rules refuse writes.

The mode is decided in this order:

1. `RULECAST_MODE`: `unattended`, or `attended` (also `interactive`). It overrides the config, so
   an orchestrator can set it per run.
2. `mode:` in `.rulecast-config.yaml`.
3. `CI` or `GITHUB_ACTIONS` set (and not `false`, in any case, or `0`): unattended.
4. Otherwise attended.

An unknown `RULECAST_MODE` value is ignored: `rulecast doctor` warns about it, and a hook writes it
to its debug log. A missing terminal does not count, because a hook never has one. `rulecast doctor` prints the mode
it would run in from your shell, and where that came from. The mode applies to agent hooks only.
When the hook script finds no rulecast to run, it says so at the start of a session, and in unattended mode at every stop as well. It tells unattended mode from the environment alone (`RULECAST_MODE`, `CI`, `GITHUB_ACTIONS`), never from the config's `mode:`, which it cannot read.
`rulecast run` in a git hook or a CI job always runs the rules as written: there is no agent there
to answer. The exception is `rulecast run --session <id>`, which shows a session's findings: it runs
in the mode that session's hooks recorded, so it lists what the stop blocks on. With `/goal`, see
[loops.md](loops.md#a-goal-that-rulecast-decides).

```yaml
mode: unattended
unattended:
  max_blocks: 6
  escalate: [python/no-print]
```

### enforced_by

Every rule sits on one layer of the enforcer ladder, from the most certain to the least:
`structure`, `external`, `detector` (a rulecast detector), `judgment` (an `llm` rule) and
`guidance` (a touch rule). `rulecast list`, `validate` and `audit` show each rule's layer. A rule
whose convention a rulecast detector does not enforce says what does:

```yaml
- id: no-bare-except
  name: No bare except
  files: \.py$
  enforced_by:
    external:
      run: [ruff, check, --select, E722, --output-format, json]
      output: json
      rules: [E722]
  context:
    - "@docs/conventions.md#errors"
  examples:
    bad:
      - path: app/users.py
        code: |
          try:
              fetch()
          except:
              log.error("failed")
    good:
      - path: app/users.py
        code: |
          try:
              fetch()
          except FetchError:
              log.error("failed")
  provenance:
    correction: Catch the error you expect, never everything
    not_higher: no type can forbid a bare except; ruff already checks it in pre-commit

- id: services/domain-errors
  name: Services raise domain errors
  enforced_by:
    structure: HTTPException is not importable outside app/api (import-linter contract api-boundary)
  context:
    - "@docs/conventions.md#errors"
```

- **`external`**: another tool's check. `run` is the command as the project runs it, such as
  `[pre-commit, run, ruff, --files, "{{files}}"]`, so the rule's examples prove that the check
  the project really runs catches the break. Its other keys are the `command` detector's: `cwd`,
  `output` (default `exit`: a non-zero exit is the finding), `rules` (with an output that reports
  rule ids, only those count, which pins the proof to one lint rule) and `exit_codes`
  ([detectors.md](detectors.md#command)). rulecast never runs it in the agent's turn or in
  `rulecast run`: the tool's own output explains itself, and the project's git hooks and CI run it.
  `rulecast test` and `rulecast audit` run its examples.
- **`structure`**: one sentence on what makes the mistake impossible. Nothing runs, so it takes no
  `examples`. While the old form is still in the code, add a pattern rule that locks it out (see
  "something is being replaced" in [DRAFT-RULES.md](../DRAFT-RULES.md)).
- Both need `context`, the section that states the convention. Neither takes `detect`, `message`,
  `stages`, `scope`, `refuse_write`, `expect` or `context_by_rule`, and an external rule takes no
  `baseline` examples: its check judges a file, not an edit.

### provenance

Where a rule came from: `correction`, the correction it was made from, as one sentence about the
code; `from`, where (a session, a pull request, a commit); and `not_higher`, why no higher layer of
the ladder holds the convention. Optional on every rule. add-rule writes it.

### Examples

`examples` holds `good` code the rule must leave alone, `bad` code it must flag, and `baseline`
edits whose findings it must sort into new and pre-existing. `rulecast test` runs them. How it
measures a rule on real files and recent commits (`--against`, `--history`, `--max-rate`) is in
[output.md](output.md#rulecast-test).

```yaml
examples:
  good:
    - path: backend/app/services/users.py
      code: |
        log.info("created user %s", user.id)
  bad:
    - path: backend/app/services/users.py
      code: |
        user = create(name)
        print("created user", user.id)
      expect: { lines: [2] }
      fixed: |                     # optional, for a rule with fix (below)
        user = create(name)
        log.info("created user", user.id)
  baseline:
    - path: backend/app/services/users.py
      before: |
        def create_user(name):
            user = create(name)
            print("created user", user.id)
            return user
      after: |
        def create_user(name):
            user = create(name)
            user.save()
            print("created user", user.id)
            print("saved")
            return user
      expect: { new: [5], preexisting: [4] }
```

- **`path` is required** and must match the rule's own `files`, `exclude` and type keys — those, and
  `ast-grep`'s choice of parser, are all decided by the path, so an example without the right one
  tests a different rule. A path the rule would never be given is a `rulecast validate` error.
- **A `bad` example passes on at least one finding**, unless its `expect` says more:
  - `count`: exactly this many matches.
  - `lines`: the line each match starts on (line 1 for a finding about the whole file, such as a
    `path` rule's). Compared as a set: every listed line has a match starting on it, and no match
    starts on a line not listed. Two matches on one line need the line once.

  Pin `lines` when it matters that the rule fires on the right line, not merely somewhere: an
  over-broad pattern passes a bare `bad` example by matching the wrong line. A line past the end of
  `code` (empty `code` counts as one line), or a `count` below the number of `lines`, is a
  `rulecast validate` error. `good` examples take no `expect`: theirs is "nothing".
- **A `baseline` example is an edit.** `before` is the file when the agent first opens it, `after`
  the file once it has edited it. `rulecast test` sorts the rule's findings in `after` into new and
  pre-existing the way a session would, by the rule's own [`scope`](#instance-and-container-rules),
  and the example passes when the start lines of its new findings are exactly `expect.new` and
  those of its pre-existing ones exactly `expect.preexisting`, as sets. A status left out must have
  no findings, so `expect: {}` means "no finding at all". It catches a rule that reports code the
  edit did not touch as new: a regex that spans lines, an `ast-grep` rule that matches a whole
  function, a `container` rule. To catch a match that is too wide, put the edit's unrelated line
  inside the block that holds the old violation, next to it but not on it, as above.
- **Some rules have no baseline example to give.** A `path` rule's file is the break or it is not.
  An `llm` rule only reports lines the edit changed, so an untouched old violation is never
  reported, as in a session; its baseline is never measured either, so an `llm` `container` rule
  classifies as `instance`. An `enforced_by: external` rule takes none: its check judges a file, not
  an edit.
  Baseline examples count towards neither precision nor recall.
- A `path` rule has no `good` example to give: every file it matches is a violation by definition.
- An `llm` rule's examples are only run when you name the rule — `rulecast test` on its own skips
  them, because running one costs a model call.

Write the examples from real code in the repository rather than inventing them, and treat a failing
example as a wrong rule before a wrong example.

### Fixes

A `regex` or `ast-grep` rule can carry a `fix`: the text that replaces each match. Only
`rulecast fix` applies it. Agent hooks never do: rulecast never rewrites an agent's file behind its
back, so under a hook a fixable finding is delivered like any other.

```yaml
- id: python/logger-not-print
  files: '\.py$'
  detect:
    regex:
      pattern: 'print\((?<args>[^)]*)\)'
      fix: "log.info({{args}})"
  message: "{{file}}:{{line}} uses print. Use the logger."
  examples:
    bad:
      - path: app/x.py
        code: |
          print("hi")
        fixed: |
          log.info("hi")

- id: frontend/logger-not-console
  files: '\.tsx?$'
  detect:
    ast-grep:
      language: tsx
      rule: { pattern: "console.log($$$ARGS)" }
      fix: "logger.debug($$$ARGS)"
  message: "{{file}}:{{line}} uses console.log. Use the logger."
  examples:
    bad:
      - path: src/x.ts
        code: "console.log(a, b)\n"
```

- **`regex`:** a template in the message's `{{name}}` syntax, with the pattern's named groups and
  `{{text}}` (the whole match). Values go in exactly as matched, line breaks included. `{{file}}`,
  `{{line}}`, `{{column}}` and `{{rule}}` are refused: they would be written into the code. A
  literal `{{x}}` in the replacement (Vue, Jinja) is read as a variable; an unknown one is a
  `rulecast validate` error.
- **`ast-grep`:** ast-grep's own syntax. `$NAME` is the text its node matched; `$$$NAMES` is the
  source from the first matched node to the last, so separators and comments between them are kept.
  A fix over several lines has lines 2 and on indented like the line the match starts on. A fix may
  only name metavariables the rule captures. ast-grep's `FixConfig` object (`expandStart`,
  `expandEnd`), `transform` and `rewriters` are not supported.
- **A fix needs a `bad` example.** A rule with `fix` and no `bad` example keeps running, but its fix
  is dropped and `rulecast validate` warns. `rulecast test` applies the fix to every `bad` example:
  the rule must not fire on the result, and when the example gives `fixed`, the result must equal it
  exactly (a failure prints the diff). `rulecast fix` runs these checks again before it applies a
  fix, and skips a rule that fails them.
- **What it does:** `rulecast fix [RULE_ID] (--files F... | --all-files | --from-ref A)` fixes every
  finding of a fixable rule in those files, pre-existing ones too, and then checks them as
  `rulecast run` would; `--dry-run` prints the diff and writes nothing. A fix after which the rule
  still matches the text it wrote is undone and reported as unresolved, so a second run changes
  nothing. The exception is a file still changing after 10 passes, such as `aa` → `a` on a long run
  of `a`s: what the passes did is written, a warning says it is not finished, and the next run goes
  on from there. Findings with a `rulecast-ignore` are left alone. An ignored match over several
  lines protects every line of it, so a finding of the same rule nested inside it is not fixed
  either. Fixes stay within one match in one file: no fix spans files, and `llm` and tool rules have
  none.
- **What it will not write:** a symlink (it is reported, not followed), a file with a symlinked
  directory in its path, a file whose real path is outside the project, a file that is not UTF-8, and
  a file that changed after it was read, checked again just before it is replaced. A file whose text
  comes back to an earlier one while fixes are still pending after 10 passes (two rules undoing each
  other) is left as it was, and so is a file where a fix would move a `rulecast-ignore` comment away
  from the finding it is for; their findings are reported as unresolved. A file that cannot be
  written is reported, and the others are still written. `--dry-run` leaves out the same files. A
  file is replaced through a rename, so its mode is kept, but another hard link to it keeps the old
  content.

### Messages

A rule that fires three or more times has its `message` printed once, with the variables shown as `{name}`, and one line per site under it carrying that site's values. So write the message as one sentence that holds for every site — what to do instead, not just what is wrong — and let the capture groups carry what differs. A message that is nearly all variables, such as `"{{file}}:{{line}} {{text}}"`, has nothing to print once and is repeated per finding.

### File types

`file` (every file), `text` (every extension below), `python` (`.py`, `.pyi`, `.pyt`, `.wsgi`, `.tac`, `.gyp`, `.gypi`, `wscript`, `.pdbrc`), `pyi`, `ts` (`.ts`, `.mts`, `.cts`), `tsx`, `javascript` (`.js`, `.mjs`, `.cjs`), `jsx`, `markdown` (`.md`, `.markdown`), `mdx`, `yaml` (`.yaml`, `.yml`, `.eyaml`, `.yamlld`, `.clang-format` and other config names), `json` (`.json`, `.ipynb`, `.geojson`, `.jsonld`, `.babelrc`, `Pipfile.lock` and others), `toml` (`.toml`, `Cargo.toml`, `Cargo.lock`, `Pipfile`, `poetry.lock`), `css`, `scss`, `html` (`.html`, `.htm`, `.xhtml`), `shell` (`.sh`, `.bash`, `.zsh`, `.csh`, `.bats`, `.bashrc`, `.envrc`, `PKGBUILD` and other shell files), `sql`, `go`, `rust` (`.rs`), `plain-text` (`.txt`, `README`, `LICENSE`, `AUTHORS` and other such names, `README.md` too). These follow pre-commit's identify 2.6: a file name counts by its first part identify knows (`README` in `README.md`). An executable file whose name and extension identify doesn't know (no extension, or one such as `.foo`; never `deploy.rb`, which identify types as Ruby) is typed by its shebang, read as identify reads it: `python`, `python3.12` or `pypy` gives `python`; `sh`, `bash`, `zsh`, `dash`, `ksh` and other shells give `shell`; `node` gives `javascript`, also through `#!/usr/bin/env [-S] …`, a quoted interpreter path, or nix-shell's `-i` on a later `#!` line. Only its first 256 bytes are read (4 KiB for nix-shell), once per file per run, and only for a rule that has type tags. A symlink has no type, as in identify: a rule with type tags never takes it, and its `exclude_types` never leave it out. `ts` does not include `tsx`: write `types_or: [ts, tsx]`. An unknown tag is a `rulecast validate` error.

### Stages

- `touch`: the first time an agent reads or edits a matching file in its context, the rule's `context` is delivered, without a message. Every touch rule that matches the file is delivered together, and a section inside a whole file sent with it is sent once. When it is more than one message holds, the rules that cite the least text go first (on a tie, the fewest items, then config order), so a rule citing a whole file usually goes after one citing a few sections, and what does not fit is named for the agent to read. When touch rules of other configs above the file match it too, the message is divided equally among the configs. `rulecast doctor` reports each file whose touch context does not fit in its share.
- `edit`: the detector runs on each file the agent edits.
- `verify`: the detector runs when the agent stops, on the files it changed, and in `rulecast run`. A staged `rulecast run` (no file flags, the pre-commit check) skips `llm` rules unless given `--llm`.
- `commit-msg`: the detector judges a commit message, in `rulecast run --commit-msg FILE`, which the commit-msg git hook runs ([Git hooks and CI](../../guides/git-hooks-ci.md#commit-messages)). Anything from the scissors line down is left out, and git's comment lines are blanked, so a finding's line is the line in the message file. Every config in the repository judges the message with its commit-msg rules. Findings name the message `COMMIT_EDITMSG`, and every one is new. It is the rule's only stage. The detector must judge the text it is given (`regex`, `ast-grep`), and can't be `llm`, which would cost money on every commit. The rule has no `files`, `exclude`, `types`, `types_or`, `exclude_types`, `scope`, `refuse_write` or `fix`.

Defaults, in order: the rule's `stages`, then `default_stages`, then `[touch]` for rules without `detect` or the detector's own defaults, which [detectors.md](detectors.md) gives for each. A rule without `detect` needs `stages: [touch]` and `context`. A rule with `detect` needs `edit`, `verify` or `commit-msg` among its stages.

### Overrides

An entry under a rule repo is merged over the published rule key by key. The merge is shallow: an overridden `detect`, `context` or `context_by_rule` replaces the whole value. `@` paths in an overriding `context` or `context_by_rule` resolve against your project; the published rule's own paths resolve against the rule repo.

## Context references

```yaml
context:
  - "@AGENTS.md"                       # the whole file
  - "@AGENTS.md#frontend-data-flow"    # one section
  - path: "@docs/state.md"
    mode: read                         # tell the agent to read it instead
```

- **Path**: `@` plus a path relative to the project root, or to the rule repo's root for rules published there. Any text file. A path may not leave its root.
- **Anchor**: `.md` and `.mdx` only. The GitHub heading slug: lowercase, punctuation dropped, spaces turned into `-`; repeated headings get `-1`, `-2`. The section runs from its heading to the next heading of the same or a higher level, subsections included.
- **Mode**: `inject` delivers the content; `read` tells the agent to read the file. The default is `context.mode`.

### Per lint rule

A `command` rule whose tool reports rule ids can cite a section for each of them:

```yaml
- id: semgrep/backend
  name: Backend semgrep rules
  files: ^backend/.*\.py$
  detect:
    command:
      run: [semgrep, --config, .semgrep.yml, --sarif, "{{files}}"]
      output: sarif
  message: "{{message}} ({{ruleId}})"
  context_by_rule:
    no-raw-sql: "@docs/conventions.md#queries"
    no-print: ["@docs/conventions.md#logging", "@docs/conventions.md#errors"]
```

- **Keys** are the tool's rule ids exactly as `{{ruleId}}` shows them. A key that never fires does nothing; `rulecast list` shows each mapping.
- **Values** are one reference or a list, in the `context` syntax, `mode` included. Each is checked like `context`: a missing file or anchor disables the rule, named as `context_by_rule.<id>: …`.
- A mapped section is delivered only when a finding of that lint rule is, after the rule's own `context`. The first finding of that lint rule in a block says `see <ref>`. A finding of a lint rule with no mapping says `upstream docs: <url>` instead, when the tool gives one.
- The mapping lives in `.rulecast-config.yaml`, so the project's docs stay free of rulecast syntax.

rulecast dedupes references: content the agent already has in its context is not delivered again.
