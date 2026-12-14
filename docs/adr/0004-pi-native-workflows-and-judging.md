# 0004: Pi guards, workflows and isolated CLI judging

- Status: Accepted
- Date: 2026-12-13

## Context

Pi's public 1.10.0 interface supports native tool refusal, settlement continuation
and discovery-free print judging. Personal installation is user-wide, unlike
Claude Code's checkout-local personal scope. A custom launcher may inject explicit
extensions even when discovery is disabled.

This supersedes [ADR 0003](0003-codex-native-workflows.md). Retain its Codex guard,
subagent, workflow ownership and replay decisions. Its no-tools Codex judging blocker
is superseded by [ADR 0008](0008-codex-native-judging.md), which accepts read-only
judging without claiming no-tools isolation. [ADR 0002](0002-native-hook-reconciliation-and-cancellation.md)'s
Codex worktree restriction and Pi RPC settlement cancellation limit remain in force.

## Options considered

- Install Pi personal settings as settings.local.json: not a native Pi location.
- Resolve native user scope once, with environment-aware roots and artifacts:
  preserves installation, diagnostics and removal consistency.
- Run a user's arbitrary launcher as judge: convenient, but permits injected
  extensions and recursive enforcement despite discovery-disable arguments.
- Verify the installed public package entry and isolate its invocation: retains
  native credentials while making discovery controls enforceable.

## Decision

Reuse core batch refusal policy and snapshot evidence. Pi reconstructs the complete
edit call in memory using the public tool's matching semantics; unknown or stale
proposals pass through for postwrite checking. Native block/reason responses stop
mutation, while settlement continuation keeps working in interactive, print and
RPC modes. Formatter model-text metadata records delivered Pi context without
adding Pi wire-format knowledge to the statistics pipeline.

Resolve personal targets through PI_CODING_AGENT_DIR or HOME/.pi/agent, preserving
project-local .pi settings and Claude checkout scope. Generate Pi workflow skills
from the existing workflow sources and protect them with hash-backed ownership.
Distinct project/personal extension modules coordinate one owner per public
session manager. CLI discovery uses the session cwd, not the extension location;
reload, replacement and shutdown cancel pending work without duplicate delivery.
Installation tests must supply temporary HOME and PI_CODING_AGENT_DIR values.

The Pi provider verifies the public package entry and supported runtime version;
wrappers require an explicit RULECAST_PI_CLI override naming that entry. It invokes
Node with a disposable cwd, native authentication environment and explicit flags
disabling tools, MCP, extensions, skills, prompt templates, themes, context files,
project approval and session persistence. An explicit system prompt and empty
append prompt suppress global SYSTEM.md and APPEND_SYSTEM.md discovery. Offline
startup does not prohibit the intended model request. Parse only the final
assistant message after native settlement; errors and incomplete/aborted responses
are failures, even with exit zero. Never read or copy credentials.

[ADR 0005](0005-pi-exact-model-preflight.md) tightens this judge with an
explicit provider constraint and a prompt-free exact-model preflight before
inference; it also clarifies path normalization and failed-mutation replay.

Pi replay follows recorded JSONL tree ancestry and correlated successful tool
results, using complete recorded reads as baselines. Unknown history remains
unknown. Fork ancestry is not evidence of live subagent ownership.

## Consequences

Pi gains guarded writes, native approved workflows, user-wide installation, replay
and authenticated CLI judging without replacing core evaluation or copying auth.
Native extension-only model providers are unavailable during isolated judging.
The public Pi contract does not establish general subagent ownership; custom
launchers are not a dependency. RPC abort still cannot interrupt a settlement child
through the public interface; timeout remains bounded at 120 seconds.

Synthetic public-runtime fixtures verify discovery suppression without paid model
calls. Live interactive/print enforcement with authenticated models remains
unverified and tracked in #104, rather than described as full Claude Code parity.
