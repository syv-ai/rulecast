# Set up rulecast in a project

Use this when the developer asks you to set up rulecast. rulecast delivers a project's conventions to coding agents while they work: rules in `.rulecast-config.yaml` pair a check with a message and a pointer to the doc section it enforces.

Setup is short. You read what the repository can tell you, show the developer one page of defaults with the few questions only they can answer, and write it once they approve.

Relative links in this file resolve against this file's own URL. Commands below say `rulecast`. If `rulecast` is not on the PATH, use `npx @syv-ai/rulecast`.

## 1. The developer is there

Every decision here is the developer's. Ask, and wait for the answer. If you were told to work without the developer, stop and say why: rulecast enforces conventions the developer chose, and nobody else can choose them.

## 2. Find first

Run init's dry run first where sessions start, then in each directory it lists under `packages` that may get a config:

```sh
rulecast init --dry-run --format json
```

It writes nothing in the project. It fetches the catalog's rule data into rulecast's cache. When the catalog cannot be reached, it uses the newest copy already in the cache and says so in `notes`; with no copy cached, `catalog` is `{ error }`. What the table in step 3 reads from it is named there (`committers`, `packages`, `sessions`, `gitHooks` and `ci` sit under `detected`). Beyond that:

- `committers` is null when nobody committed in the last six months (bots left out), or in a shallow clone.
- `generated` and `vendored` list at most 20 files; `notListed` counts the rest. They are offered only when the catalog has the rule that covers them (`generated-code`, `vendored-code`).
- `ci` lists every CI config found, each with its `system` (`github-actions`, `azure-pipelines`, `gitlab-ci`, `circleci`, `bitbucket-pipelines`, `jenkins`) and the coding `agent` it runs, or `null`.

Then read what needs judgement:

- The docs: `README`, `AGENTS.md` or `CLAUDE.md`, `CONTRIBUTING`, anything under `docs/`. Note the conventions they state that code could show, such as "never edit `src/client/` by hand".
- Your own memory of this project, if you keep one (in Claude Code, `~/.claude/projects/<project>/memory/`). Corrections the developer made before are the best candidates for rules.
- Whether rulecast is installed: a devDependency puts it at `node_modules/.bin/rulecast`, and `command -v rulecast` finds one on the PATH (the standalone binary, or a global install). Note whether there is a `package.json`, and whether it lists its dev tools (linters, test runners) in devDependencies.

## 3. Defaults and questions

Each item on the page gets a default from what you found. Only the items below marked **always** are questions; the rest are defaults the developer can strike or change. Put your recommendation first.

| Item | Default from | Default | Becomes a question when |
|---|---|---|---|
| Who it's for | `committers.count` | 2 or more: a team. 1: solo. Hooks `--scope shared` either way: with one committer the shared file affects only them, and the next person to join gets the hooks. Say they can keep them personal with "*N*: personal" | `committers` is null |
| Install | `node_modules/.bin/rulecast`, `command -v rulecast`, and whether `package.json` lists the project's dev tools | the one already installed, if any; else the devDependency when `package.json` lists them, so everyone runs the same version; else the standalone binary, which needs no Node and no change to the project. The row lists the three options (devDependency, standalone binary, global `npm install -g`), and its `detail` is the exact command step 6 will run | never |
| Sessions start | where init runs, and `sessions` | here; each directory in `sessions` is listed as "sessions may also start in X", with `rulecast install --agent` there | never |
| Configs | `packages` and existing configs | one at the top, and one in each package that already has its own config, agent doc or `.claude/` | never |
| Pre-commit entry | `gitHooks` | on when pre-commit, lefthook or hk is there without rulecast; `off` for husky, which init can't read; left out when rulecast is already in it | never |
| CI | `ci` | an aside in the footer naming each `system` found: rulecast never edits CI. For `github-actions`, point to [Git hooks and CI](https://syv-ai.github.io/rulecast/guides/git-hooks-ci/); for any other, the same steps in its own syntax: install rulecast, then `rulecast doctor --ci` and `rulecast run --from-ref <base>` | never |
| Conventions location | the config's `conventions`, else an existing folder such as `docs/conventions/`, else `primaryDoc` | that path | none of the three exists |
| Generated paths | `generated` | each on, with `--generated` | never |
| Vendored paths | `vendored` | each on, with `--vendored` | never |
| Catalog rules | `catalog.rules` with `matching` above 0, `installed: false`, not in a pack, not metered | each on, with `--catalog` | never. A metered one waits for the llm answer and is `off` until then |
| Stated conventions and memory corrections | your reading | each on: drafted after setup, one at a time | never |
| Up front or as you go | rulecast's default | as you go; struck, it takes the up-front path ([CONVENTIONS.md](CONVENTIONS.md)) | never |
| Weekly stats summary | the config's `stats.weeklySummary` | `off`, unless the config already has it on. Turned on, it is written with `--weekly-summary` | never |
| **llm rules** | | | **always**: they cost money per file, and the files leave the machine. Mark no option as recommended. The options are "no" and a model each; say what each model can do: Haiku only for simple, clear questions, Sonnet or stronger for anything that takes judgement |
| **Agent loops with nobody watching** | each `ci` entry with an `agent` is shown as found | | **always**: it makes rulecast stricter, and the repository can't show local `/goal` or `claude -p` runs |

The weekly stats summary row's `why` says what turning it on keeps, as the example page's does.

Stated conventions become candidates only when a pattern in the code can show them, at most five. One that names a generated path is not a candidate of its own: it joins that path's item, with a note that `AGENTS.md` says so too.

The loop answer decides the loop-safety pack (`rulecast add loop-safety`) and `RULECAST_MODE=unattended` for those runs. The llm answer decides `--llm-model` and `--llm-provider`; the provider is your own harness's (`claude-code` in Claude Code). Without a yes, no llm rule is ever proposed.

## 4. Show the page and ask

Fill [setup-page.html](setup-page.html) to publish the page as an artifact (it is a fragment, which the publisher wraps in its own document), or [setup-page.local.html](setup-page.local.html), the same page as a whole document, to show it as a local file outside the repository. Copy the file and replace only the JSON in its `setup-data` block. Its head comment describes the fields, and how items are numbered (`n`) and marked (`state`). In that JSON, write every `<` inside a string as `\u003c`, as `init --format json` already does, so text such as a closing script tag cannot end the block early.

- `questions`: the open questions from step 3, with their options and why they are asked.
- `tree`: the repository as setup touches it. Configs, where sessions start, the conventions file or folder, generated and vendored paths, the files that change (`package.json` and its lockfile too, when rulecast is added as a devDependency), and what is not touched.
- `rules`: catalog rules, generated and vendored paths, each with its state.
- `decisions`: the setup rows from step 3. `found` is what step 2 showed, or null. `value` is the default. `why` says what it means here. `detail` shows exactly what changes: run the dry run again with the default flags and take the file contents from its `changes[].content`. For the install row, `detail` is the exact command step 6 will run (for the standalone binary, the whole command shown there).
- `candidates`: the stated conventions and memory corrections to draft as rules after setup.
- `footer`: what to say ("**go ahead**, or name numbers to strike or change"), which questions need an answer either way, and what the developer does themselves, such as CI.

If you have a tool that publishes private artifacts, publish the page there. Otherwise write it outside the repository, open it in the browser if you can, and tell the developer where it is.

In the same turn, ask every question on the page with your question tool, and add one last question: "Everything else on the page: go ahead as shown / I'll name what to change". A question tool may cap how many questions one call takes (Claude Code's takes 4), and the go-ahead counts toward that cap. When they don't all fit in one call, split them over two calls in the turn, with the go-ahead last in the second. When they don't fit in two, ask the rest in the next turn, and the go-ahead last of all. When the developer answers every question and picks go ahead, that is approval.

## 5. The reply

- Map what the developer says to numbers ("strike 4 and 7", "turn on 6", "2: also `backend/`", or free text) and repeat it back in one line.
- If the reply only strikes items, turns `off` items on, or answers the questions with options the page listed, that approves the page as amended. Say in one line what you will write ("Writing everything on the page except 5 and 8, llm rules with sonnet"), and write it.
- If it changes a value or adds an item, show the page again with the change, keeping every number, and ask again.
- Ask again any question left unanswered.

## 6. Write

Only after the developer approves. First, install rulecast as approved, by running exactly the command the page showed. If the developer would rather run it themselves, give them the command and wait. Never install anything the page did not show.

- **The standalone binary:** this downloads the binary for this machine and its checksum from the latest release, checks them, and installs it as `~/.local/bin/rulecast`. Run by you, with no terminal to ask through, it installs those defaults and says so. It changes no shell startup file, since those are the developer's, and prints the line that puts the directory on the PATH:

  ```sh
  curl -LsSf https://syv-ai.github.io/rulecast/install.sh | sh
  ```

  The hooks find it there without the PATH. For the rest of setup, run rulecast by the path it printed (`~/.local/bin/rulecast`). Give the developer the line it printed, to add to their shell's startup file themselves, or to run the installer in their own terminal, which offers to add it. Everyone whose sessions run here installs it the same way. Tell the developer.
- **The devDependency:** add `@syv-ai/rulecast` with the project's package manager (`pnpm add -D`, `npm install -D`, `bun add -d`). The agent hooks and git hooks run that one first, so everyone gets the same version.
- **A global install:** `npm install -g @syv-ai/rulecast`. The hooks run it only when there is no devDependency. Everyone whose sessions run here installs it the same way.

These are the install row's three options. The hooks look for the project's `node_modules/.bin/rulecast` first, then for `rulecast` on the PATH, where the standalone binary and a global install both are, then in the standalone binary's install directory. Then, in each config's directory:

```sh
rulecast init --agent <your adapter, e.g. claude-code> [--scope personal] [--catalog id,id] [--generated path,path] [--vendored path,path] [--llm-model <the model they chose> --llm-provider <your harness, e.g. claude-code>] [--conventions docs/conventions/] [--weekly-summary]
```

Pass `--weekly-summary` where the developer turned on the weekly stats summary. Pass `--agent` only where sessions start. In a config's directory where they don't, pass `--no-agents` instead: hooks there would never run, and the install where sessions start already reaches that config.

`init` writes the config and the agent hooks, validates them, and says what to commit. With `--format json`, that is each `changes[]` entry with `commit: true`, then `alsoCommit`: the hook script the shared settings run, when init left it as it was and it was never committed. `--generated` and `--vendored` add `generated-code` and `vendored-code` with `files` widened by those paths. If it fails with `unknown agent`, rulecast has no adapter for you yet: run it with `--no-agents`, and tell the developer rulecast cannot deliver rules to you yet. For any other failure, show the developer its output and stop.

Then, as the page says:

- **Sessions starting somewhere without a config:** with shared hooks, run `rulecast install --agent <name>` there: a shared file serves only sessions started in its own directory. Personal hooks need nothing more: they have one file, `.claude/settings.local.json` at the checkout's top (the main checkout's, from a worktree), which Claude Code reads for every session in the checkout and its worktrees; `rulecast install --scope personal` writes it from anywhere. The two never both run rulecast: a personal install refuses while any shared rulecast hooks exist where this checkout's sessions start, a shared install refuses while the personal file has them, and each refusal names the file and the `rulecast uninstall --scope <x>` to run, and where.
- **Pre-commit:** add rulecast's entry to `.pre-commit-config.yaml`, `lefthook.yml` or `hk.pkl` as [Git hooks and CI](https://syv-ai.github.io/rulecast/guides/git-hooks-ci/) shows: the `rulecast` hook, and `rulecast-push` (lefthook and hk: the `pre-push` step) if the project runs pre-push hooks. Show the change first.
- **Conventions:** create the file or folder if it is new, with what the developer agreed should go in it. Show it first.
- **Agent loops with nobody watching:** `rulecast add loop-safety` adds the catalog pack that catches the shortcuts a loop takes to make tests pass. Tell the developer to set `RULECAST_MODE=unattended` for those runs. Set `mode: unattended` in a config only if nothing but those runs uses it: it makes every session there stricter.
- **CI:** tell the developer to add `rulecast install` and then `rulecast doctor --ci` before the agent step, after a step that installs rulecast as the install row did. For the devDependency that is the project's install (`npm ci`), and the two run as `npx rulecast …`; otherwise it is the install command above (for the standalone binary, in GitHub Actions it adds its directory to `$GITHUB_PATH`). Don't edit CI yourself.

Then tell the developer what to commit: the files init named, and the files you changed or created after it.

## 7. Then

**Checks the project already runs.** The project's linters, type checker and git hooks already tell the agent what they find. When one of them enforces a convention the developer cares about, record it with `/rulecast:add-rule` as an `enforced_by: external` rule, so `rulecast audit` shows the convention is enforced and its examples prove it. Offer this once, after the candidates below; never for every lint rule.

Draft each candidate the developer kept, one at a time: in Claude Code with `/rulecast:add-rule`, elsewhere with [DRAFT-RULES.md](DRAFT-RULES.md) for that one convention. Show each draft and get it approved on its own.

With none kept, tell the developer in two sentences how to add a rule later, and stop. Catalog rules can be adopted later too: `rulecast list --catalog` shows them, and `rulecast add <id>` adopts one.

**Up front** (the developer struck "as you go"): follow [CONVENTIONS.md](CONVENTIONS.md).

## Never

- Never write anything before the developer approves the page.
- Never write an item the developer has not seen on the page.
- Never take "go ahead" as an answer to a question on the page.
- Never add a `rulecast-ignore` comment or set `enabled: false` on a rule without the developer's agreement. Ignores added during a session are reported to the developer when you stop.
- Never edit agent hook settings (such as `.claude/settings.json` and the `.claude/hooks/rulecast.sh` it runs) by hand: `rulecast init`, `install` and `uninstall` manage them.
- Never set rulecast up without the developer.
- Never commit. The developer reviews and commits.
