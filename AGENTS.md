# AGENTS.md

rulecast delivers a project's conventions to coding agents while they work. It runs as agent hooks: when an edit breaks a rule, the agent gets the finding and the doc section the rule cites in the same turn. Runs from CLI for git hooks and CI too.

## Commands

```sh
All standard pnpm commands, like install, build etc.
pnpm perf               # edit-hook latency budget (p95 < 500 ms)
pnpm plugin-eval        # the plugin's eval suite (evals/rulecast-plugin/), by hand: pnpm plugin-eval --scaffold --allow-tools Edit Write Bash
pnpm binary             # standalone binary with bun
```

To run CLI from source: `packages/rulecast/node_modules/.bin/tsx packages/rulecast/src/cli.ts <command>`.

Docs site (`packages/site`, Astro Starlight, private):

```sh
pnpm --filter @syv-ai/rulecast-site dev     # or build / preview / test / typecheck
```

### Generated files: regenerate, never hand-edit

CI checks each of these with `--check`:

- `pnpm manifest` → `.rulecast-rules.yaml`, the catalog manifest built from `packages/rules-*/rules.yaml`.
- `pnpm lenses` → `agents/lenses/`, the pages agents read from the lens catalog in `packages/lenses/` (it validates the catalog first).
- `pnpm readme` → `packages/rulecast/README.md` and `LICENSE`, mirrored from the root ones. Edit the root `README.md`, then run this.
- `pnpm sync-version` → `packages/rulecast/src/core/version.ts` from `package.json`, and the version in the README, `guides/git-hooks-ci.md`, `agents/reference/rule-format.md`, `agents/DRAFT-RULES.md`, `install.sh` and the plugin (its manifest and skills), plus embedded native workflow assets and
  `.agents/skills/` and `.pi/skills/`. It also writes the git-hook commands into `.pre-commit-hooks.yaml` and the guide's lefthook and hk snippets, and the `.local.html` copies of `agents/setup-page.html` and `agents/conventions-review.html`.
- `pnpm demo` → `.github/assets/demo.svg`, the README's terminal demo, from the README's opening output and a renderer golden.

### Git hooks

- **pre-commit** (lefthook) runs biome with `--write` on staged files, then **rulecast on its own staged files**, then typecheck. The repository's own rules are in `.rulecast-config.yaml`.
- **pre-push** runs `pnpm test`.

### Releases

- Releases go through changesets: `pnpm changeset`, then pick `@syv-ai/rulecast`. On `main`, `release.yml` opens the version PR. When that is merged it publishes to npm, tags `vX.Y.Z`, cuts the GitHub Release, and then *calls* `binaries.yml` and `pages.yml`.
- Tags must be bare `vX.Y.Z`. The repository is also a rule repo, resolved by tag.

## Architecture

### CLI package (`packages/rulecast/src`)

Every hook invocation is a **fresh process**, with no daemon. Each event flows through `core/pipeline.ts`. See CLI --help for overview.

Where things live:

- `adapters/` knows about one agent each (`claude-code`, `pi`, `codex`, `cli`). The core is agent-neutral: shell and session-start events are mapped by the adapter, but the working-tree comparison and the sweep live in `core/session/tree.ts`.
- `detectors/` holds `regex`, `path`, `ast-grep`, `command`, `hook` (pre-commit and lefthook hooks), `linter` (ruff, oxlint, eslint, gitleaks) and `llm`. Tool output is read in one place, `core/detection/outputs/`.
- Pi uses a generated native extension; Codex uses native command hooks. Both support native prewrite guards. Read [ADR 0004](docs/adr/0004-pi-native-workflows-and-judging.md)
  before changing bridge capabilities, workflow ownership, judging isolation or
  activation assumptions, [ADR 0006](docs/adr/0006-pi-atomic-sdk-judging.md) before
  changing Pi judging, and [ADR 0007](docs/adr/0007-codex-personal-hook-ownership.md)
  before changing Codex scope ownership. Personal Pi and Codex hooks are user-wide;
  isolate `HOME`, `CODEX_HOME` and `PI_CODING_AGENT_DIR` in installation tests.
- `testing/` holds the exported detector and adapter contract suites.
- `commands/` has one file per CLI command. `init/` is the interactive setup.
- Catalog rules live in `packages/rules-general`, `rules-loop-safety` and `rules-python`, each with `rules.yaml` and the docs its rules cite.
- `agents/` holds docs written for coding agents (`SETUP.md`, `DRAFT-RULES.md`, `reference/`). URLs to them are pinned to a tag, never to `main`; a test enforces this.


Tests sit under `packages/rulecast/test/` and mirror `src/`. Renderer and baseline behaviour is pinned by golden corpora in `test/goldens/`; recorded agent payloads are in `test/payloads/`.

### Docs site (`packages/site`)

Pages are generated at build time from `README.md`, `guides/` and `agents/` (`scripts/sources.ts` maps them). The README stays short; anything longer than a section goes in `guides/`, written for people.

## Conventions

None are written down yet. They are being settled with the developer through `agents/CONVENTIONS.md` (plan 14); until then `.rulecast-config.yaml` has no rules.
