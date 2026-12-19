# Git hooks and CI

The same rule reports the same line the same way in an agent hook, a git hook and CI. A finding is new when it matches a line you changed. One that was already there is [backlog](adopting-rules.md).

| Where | Command | Checks |
|---|---|---|
| pre-commit | `rulecast run` | Staged files, read from the index, judged against `HEAD`. `llm` rules are skipped unless you pass `--llm`: a commit should not cost money |
| pre-push and CI | `rulecast run --from-ref A --to-ref B` | Files changed between the merge base with `A` and `B`, read at `B` (the working tree without `--to-ref`). Runs `llm` rules on changed files |
| a scheduled sweep or agent loop | `rulecast run --all-files` | Everything, against a [committed baseline](adopting-rules.md#a-committed-baseline); exits 0 unless something got worse. Recipes: [`agents/reference/loops.md`](../agents/reference/loops.md) |

rulecast doesn't install git hooks. Add it to the hook manager you already use. The system hook entries below look for rulecast in the same order as the agent hooks ([What gets written](https://syv-ai.github.io/rulecast/how-it-works/#what-gets-written)).

## pre-commit

In `.pre-commit-config.yaml`:

```yaml
minimum_pre_commit_version: "3.2.0"
default_install_hook_types: [pre-commit, pre-push, commit-msg]
repos:
  - repo: https://github.com/syv-ai/rulecast-pre-commit
    rev: v0.22.0
    hooks:
      - id: rulecast
      - id: rulecast-push
      - id: rulecast-commit-msg
```

The mirror installs its own pinned Node runtime and Rulecast version; your project does not need a `package.json`, a global Rulecast installation, or system Node for these hooks. Its version follows the mirror's release, independently of any Rulecast version installed for agent hooks. The entries are `verbose`, so pre-commit shows what rulecast says even when the hook passes. Every hook entry runs `rulecast run --quiet`, so a clean commit prints nothing, and findings print in full. After changing `default_install_hook_types`, run `pre-commit install` again.

For hooks that must use the same local runtime as agent hooks, the original pre-commit entries at `repo: https://github.com/syv-ai/rulecast` remain supported with the same hook IDs. Those system hooks, like lefthook and hk below, prefer the project's local installation, then a global installation.

## lefthook

In `lefthook.yml`:

```yaml
pre-commit:
  jobs:
    - name: rulecast
      run: sh -c 'skipped=; if [ -x ./node_modules/.bin/rulecast ]; then ./node_modules/.bin/rulecast run --quiet; status=$?; [ "$status" -ne 126 ] && [ "$status" -ne 127 ] && exit "$status"; skipped="exit $status"; fi; if command -v rulecast >/dev/null 2>&1; then [ -n "$skipped" ] && echo "./node_modules/.bin/rulecast could not run ($skipped), so this hook runs $(command -v rulecast) instead" >&2; rulecast run --quiet; status=$?; [ "$status" -ne 126 ] && [ "$status" -ne 127 ] && exit "$status"; fi; installed="${RULECAST_INSTALL_DIR:-${XDG_BIN_HOME:-$HOME/.local/bin}}/rulecast"; if [ -x "$installed" ]; then [ -n "$skipped" ] && echo "./node_modules/.bin/rulecast could not run ($skipped), so this hook runs $installed instead" >&2; "$installed" run --quiet; status=$?; [ "$status" -ne 126 ] && [ "$status" -ne 127 ] && exit "$status"; fi; echo "rulecast is not installed, so this hook checked nothing. To install it, run curl -LsSf https://syv-ai.github.io/rulecast/install.sh | sh" >&2; exit 0' --
pre-push:
  jobs:
    - name: rulecast
      run: sh -c 'skipped=; if [ -x ./node_modules/.bin/rulecast ]; then ./node_modules/.bin/rulecast run --quiet --from-ref "$(git merge-base origin/HEAD HEAD)" --to-ref HEAD; status=$?; [ "$status" -ne 126 ] && [ "$status" -ne 127 ] && exit "$status"; skipped="exit $status"; fi; if command -v rulecast >/dev/null 2>&1; then [ -n "$skipped" ] && echo "./node_modules/.bin/rulecast could not run ($skipped), so this hook runs $(command -v rulecast) instead" >&2; rulecast run --quiet --from-ref "$(git merge-base origin/HEAD HEAD)" --to-ref HEAD; status=$?; [ "$status" -ne 126 ] && [ "$status" -ne 127 ] && exit "$status"; fi; installed="${RULECAST_INSTALL_DIR:-${XDG_BIN_HOME:-$HOME/.local/bin}}/rulecast"; if [ -x "$installed" ]; then [ -n "$skipped" ] && echo "./node_modules/.bin/rulecast could not run ($skipped), so this hook runs $installed instead" >&2; "$installed" run --quiet --from-ref "$(git merge-base origin/HEAD HEAD)" --to-ref HEAD; status=$?; [ "$status" -ne 126 ] && [ "$status" -ne 127 ] && exit "$status"; fi; echo "rulecast is not installed, so this hook checked nothing. To install it, run curl -LsSf https://syv-ai.github.io/rulecast/install.sh | sh" >&2; exit 0' --
commit-msg:
  jobs:
    - name: rulecast
      run: sh -c 'skipped=; if [ -x ./node_modules/.bin/rulecast ]; then ./node_modules/.bin/rulecast run --quiet --commit-msg "{1}"; status=$?; [ "$status" -ne 126 ] && [ "$status" -ne 127 ] && exit "$status"; skipped="exit $status"; fi; if command -v rulecast >/dev/null 2>&1; then [ -n "$skipped" ] && echo "./node_modules/.bin/rulecast could not run ($skipped), so this hook runs $(command -v rulecast) instead" >&2; rulecast run --quiet --commit-msg "{1}"; status=$?; [ "$status" -ne 126 ] && [ "$status" -ne 127 ] && exit "$status"; fi; installed="${RULECAST_INSTALL_DIR:-${XDG_BIN_HOME:-$HOME/.local/bin}}/rulecast"; if [ -x "$installed" ]; then [ -n "$skipped" ] && echo "./node_modules/.bin/rulecast could not run ($skipped), so this hook runs $installed instead" >&2; "$installed" run --quiet --commit-msg "{1}"; status=$?; [ "$status" -ne 126 ] && [ "$status" -ne 127 ] && exit "$status"; fi; echo "rulecast is not installed, so this hook checked nothing. To install it, run curl -LsSf https://syv-ai.github.io/rulecast/install.sh | sh" >&2; exit 0' --
```

## hk

In `hk.pkl`, add a step to your hooks. Here it sits beside the steps in a `linters` mapping:

```pkl
hooks {
  ["pre-commit"] {
    steps = (linters) {
      ["rulecast"] {
        check = #"sh -c 'skipped=; if [ -x ./node_modules/.bin/rulecast ]; then ./node_modules/.bin/rulecast run --quiet; status=$?; [ "$status" -ne 126 ] && [ "$status" -ne 127 ] && exit "$status"; skipped="exit $status"; fi; if command -v rulecast >/dev/null 2>&1; then [ -n "$skipped" ] && echo "./node_modules/.bin/rulecast could not run ($skipped), so this hook runs $(command -v rulecast) instead" >&2; rulecast run --quiet; status=$?; [ "$status" -ne 126 ] && [ "$status" -ne 127 ] && exit "$status"; fi; installed="${RULECAST_INSTALL_DIR:-${XDG_BIN_HOME:-$HOME/.local/bin}}/rulecast"; if [ -x "$installed" ]; then [ -n "$skipped" ] && echo "./node_modules/.bin/rulecast could not run ($skipped), so this hook runs $installed instead" >&2; "$installed" run --quiet; status=$?; [ "$status" -ne 126 ] && [ "$status" -ne 127 ] && exit "$status"; fi; echo "rulecast is not installed, so this hook checked nothing. To install it, run curl -LsSf https://syv-ai.github.io/rulecast/install.sh | sh" >&2; exit 0' --"#
      }
    }
  }
  ["pre-push"] {
    steps {
      ["rulecast"] {
        check = #"sh -c 'skipped=; if [ -x ./node_modules/.bin/rulecast ]; then ./node_modules/.bin/rulecast run --quiet --from-ref "$(git merge-base origin/HEAD HEAD)" --to-ref HEAD; status=$?; [ "$status" -ne 126 ] && [ "$status" -ne 127 ] && exit "$status"; skipped="exit $status"; fi; if command -v rulecast >/dev/null 2>&1; then [ -n "$skipped" ] && echo "./node_modules/.bin/rulecast could not run ($skipped), so this hook runs $(command -v rulecast) instead" >&2; rulecast run --quiet --from-ref "$(git merge-base origin/HEAD HEAD)" --to-ref HEAD; status=$?; [ "$status" -ne 126 ] && [ "$status" -ne 127 ] && exit "$status"; fi; installed="${RULECAST_INSTALL_DIR:-${XDG_BIN_HOME:-$HOME/.local/bin}}/rulecast"; if [ -x "$installed" ]; then [ -n "$skipped" ] && echo "./node_modules/.bin/rulecast could not run ($skipped), so this hook runs $installed instead" >&2; "$installed" run --quiet --from-ref "$(git merge-base origin/HEAD HEAD)" --to-ref HEAD; status=$?; [ "$status" -ne 126 ] && [ "$status" -ne 127 ] && exit "$status"; fi; echo "rulecast is not installed, so this hook checked nothing. To install it, run curl -LsSf https://syv-ai.github.io/rulecast/install.sh | sh" >&2; exit 0' --"#
      }
    }
  }
  ["commit-msg"] {
    steps {
      ["rulecast"] {
        check = #"sh -c 'skipped=; if [ -x ./node_modules/.bin/rulecast ]; then ./node_modules/.bin/rulecast run --quiet --commit-msg "{{commit_msg_file}}"; status=$?; [ "$status" -ne 126 ] && [ "$status" -ne 127 ] && exit "$status"; skipped="exit $status"; fi; if command -v rulecast >/dev/null 2>&1; then [ -n "$skipped" ] && echo "./node_modules/.bin/rulecast could not run ($skipped), so this hook runs $(command -v rulecast) instead" >&2; rulecast run --quiet --commit-msg "{{commit_msg_file}}"; status=$?; [ "$status" -ne 126 ] && [ "$status" -ne 127 ] && exit "$status"; fi; installed="${RULECAST_INSTALL_DIR:-${XDG_BIN_HOME:-$HOME/.local/bin}}/rulecast"; if [ -x "$installed" ]; then [ -n "$skipped" ] && echo "./node_modules/.bin/rulecast could not run ($skipped), so this hook runs $installed instead" >&2; "$installed" run --quiet --commit-msg "{{commit_msg_file}}"; status=$?; [ "$status" -ne 126 ] && [ "$status" -ne 127 ] && exit "$status"; fi; echo "rulecast is not installed, so this hook checked nothing. To install it, run curl -LsSf https://syv-ai.github.io/rulecast/install.sh | sh" >&2; exit 0' --"#
      }
    }
  }
}
```

The `#"…"#` raw strings take the command as it is.

## Commit messages

A rule with `stages: [commit-msg]` judges the commit message instead of files. Each hook manager above has an entry for the `commit-msg` hook (pre-commit's `rulecast-commit-msg`, installed by the `commit-msg` in `default_install_hook_types`). It runs `rulecast run --commit-msg` on the message, so every committer is checked, person or agent. An agent that commits sees the commit fail with the finding, and fixes the message.

The message is judged with the commit-msg rules of every config in the repository, at its top or in a package: a message belongs to the commit, not to a package. A commit-msg rule uses a detector that reads the text it is given, such as `regex` or `ast-grep`. It can't use `llm`: the hook runs on every commit, and a commit should not cost money. If a commit-msg rule doesn't compile, the hook fails (exit 3) rather than pass a message it didn't check. A broken rule that judges files doesn't block the commit-msg hook; the pre-commit hook reports it.

The message is judged as git will record it. Everything from the scissors line down (the diff that `git commit -v` shows) is left out, and so are comment lines, which start with `#` or with your `core.commentChar` or `core.commentString`. With `commit.cleanup` set to `whitespace`, `verbatim` or `scissors`, git keeps comment lines, and so does rulecast. A finding's line is the line in the message file. The hook can't see how the message was written, so in three cases rulecast still drops lines that start with the comment character, though git keeps them:

- the message came from `-m` or `-F` with no editor;
- a `--cleanup` was given on the command line;
- `core.commentChar` is `auto` and the message has no scissors line, so git's choice is unknown and rulecast assumes `#`.

For example, to keep AI co-sign trailers out of commits, start with Claude Code's own [`attribution` setting](https://docs.claude.com/en/docs/claude-code/settings). An empty string for each in `.claude/settings.json` stops it adding them:

```json
{ "attribution": { "commit": "", "pr": "" } }
```

A commit-msg rule is the backstop, for people and other tools. It flags only an AI `Co-Authored-By:` trailer and a line that starts with "Generated with Claude Code". Any other line, such as one naming the tool a commit came through, is left alone:

```yaml
- id: commits/no-ai-trailers
  name: No AI co-sign trailers
  stages: [commit-msg]
  detect:
    regex:
      pattern: '^(co-authored-by:.*\b(claude|copilot|anthropic|openai)\b.*|\W*generated with \[?claude code\b.*)$'
      flags: im
  message: "{{file}}:{{line}}: an AI co-sign trailer. Commits name their human author only."
```

## A team

The agent hooks and git hooks you commit run for everyone who works in the project. A teammate who hasn't installed rulecast isn't blocked:

- **Claude Code:** the hooks find no rulecast and do nothing. The start of each session says so; an unattended run hears it at every stop.
- **pre-commit, lefthook and hk:** the hook prints that rulecast isn't installed and lets the commit or push through. The same goes for a rulecast that can't start, such as the project's own when a GUI git client's `PATH` has no `node`.
- **CI:** `rulecast doctor --ci` fails when rulecast is missing, so CI is where a missing install shows up.

So everyone is checked only once everyone has installed it. A line for the project's README:

```sh
curl -LsSf https://syv-ai.github.io/rulecast/install.sh | sh
```

For lefthook or hk, install Rulecast for every contributor before expecting the hook to check changes. Add it as a devDependency (`pnpm add -D @syv-ai/rulecast`) to have the project install cover it and ensure agent hooks and system hooks use the same version. Alternatively, install it globally with the command above. The pre-commit mirror above does not need this prerequisite: it installs an isolated runtime and pinned Rulecast version itself.

## GitHub Actions

```yaml
on: pull_request
jobs:
  rulecast:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      security-events: write
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0 # rulecast needs the merge base with the target branch
      - uses: actions/setup-node@v7
        with:
          node-version: 24
      - run: npm ci
      - run: npx rulecast audit --ci
      - run: npx rulecast run --from-ref origin/${{ github.base_ref }} --format sarif --records rulecast-records --records-session "$GITHUB_HEAD_REF" > rulecast.sarif
      - uses: github/codeql-action/upload-sarif@v4
        if: always() # rulecast exits 1 on findings and 3 when a rule could not run, which is when the upload matters
        with:
          sarif_file: rulecast.sarif
      - uses: actions/upload-artifact@v7
        if: always()
        with:
          name: rulecast-records-${{ github.run_id }}-${{ github.run_attempt }}
          path: rulecast-records
```

`--records` and the artifact step keep the run's findings for `/rulecast:review` ([Records for review](#records-for-review)). Leave both out if you don't review.

`rulecast audit --ci` proves every rule against its examples, in the top config and in every config below it, running each external check for real, and fails the job when a proof breaks: a rule whose check no longer catches what it is meant to. Add `--strict` to fail also on a rule without examples, or a section of the conventions doc no delivering rule covers (none at all, or only a candidate).

The example has rulecast as a devDependency. Without one, put the install command from [Install](../README.md#install) in place of `setup-node` and `npm ci` (or after them, if the job needs Node), which puts `rulecast` on the job's PATH, and run `rulecast` where the example runs `npx rulecast`.

## CI jobs and cloud agents

A CI job, a cloud agent session or a new container starts with nothing installed. In unattended mode every stop says which rules did not run and why ("2 rules disabled: …: not in the cache"), and `rulecast run` reports `incomplete`. To have nothing to report, in the order the job runs:

1. Check out with `fetch-depth: 0` if you use `--from-ref`: a shallow clone has no merge base.
2. Install rulecast where the hooks find it, before the agent starts: `npm ci` for a devDependency, or the command under [Install](../README.md#install).
3. Run `rulecast install` (`npx rulecast install` for a devDependency). It fetches the pinned rule repos; hooks never fetch.
4. Set the mode. Unattended mode is on under `CI` or `GITHUB_ACTIONS`; elsewhere set `RULECAST_MODE=unattended`.
5. Run `rulecast doctor --ci` (`npx rulecast doctor --ci` for a devDependency). It fetches nothing, and exits 2 if a rule repo is missing from the cache, a rule's tool isn't installed, or the hooks can't run. Add `--from-ref origin/main` when the job also runs `rulecast run --from-ref`.
6. Run the agent.
7. End with `rulecast run --from-ref …`. It is the gate that counts. Add `--records` to keep its findings for review ([below](#records-for-review)).

To save a clone per job, cache `~/.cache/rulecast/repos` between jobs, keyed on `.rulecast-config.yaml`.

A new git worktree on the same machine needs only step 2: rule repos are cached per user, not per checkout. On macOS, the first edit in a new worktree is slower: macOS checks each executable the first time it runs from a new path, such as a `command` script or a `node_modules/.bin` shim. Run them once beforehand.

## Records for review

`rulecast run --records <dir>` writes the run's findings to `<dir>`, so `/rulecast:review` can count them with your agents' ([The harness loop](harness-loop.md)). Each run writes one new file, `findings-<hash>.jsonl`, named after its content. Files from different jobs never clash, and the same file collected twice counts once.

Runs of one session are compared in order: a finding that a later run no longer reports was fixed. A CI job checks out a single commit, so pass the PR's branch as the session:

| CI | `--records-session` |
|---|---|
| GitHub Actions | `"$GITHUB_HEAD_REF"` |
| GitLab CI | `"$CI_MERGE_REQUEST_SOURCE_BRANCH_NAME"` |
| CircleCI | `"$CIRCLE_BRANCH"` |
| Buildkite | `"$BUILDKITE_BRANCH"` |

rulecast stores it as `run:<branch>`. Without it, the session is `run:<branch>` when the checkout is on a branch, else `run:<commit>`. So CI and a local `rulecast run --records` on the same branch share a session, and a finding CI reported that you fixed locally reads as fixed.

The variable is empty in a build that is not for a pull request, such as a GitHub Actions push build or a GitLab branch pipeline. There, leave the flag out: on a checkout that is on a branch, the default `run:<branch>` applies. Passing an empty value would put every such build in one session.

Keep `<dir>` as an artifact, as the [GitHub Actions](#github-actions) example does. A cloud agent can write it to any volume you can copy from. To review, download the runs you want into one directory and pass it with `--from`:

```sh
gh run download <run-id> --pattern 'rulecast-records-*' --dir ci-records
rulecast review --from ci-records
```

`--from` reads the records in the directory and in every directory below it, so the one folder per artifact a download makes needs no copying. The same file in two folders counts once. A directory that does not exist is an error, so an artifact you forgot to download does not look like a run with no findings.
