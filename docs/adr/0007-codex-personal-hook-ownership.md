# 0007: Codex personal hook scope and explicit ownership

- Status: Accepted
- Date: 2026-12-13

## Context

Codex reads user hooks from CODEX_HOME/hooks.json, defaulting to HOME/.codex.
Project-only installation cannot serve users who want enforcement in every project.
Unlike Pi's coordinated native extension, two independently installed Codex bridges can
process the same event twice. Linked worktrees also read corresponding main-checkout
project layers, not simply their local hook files.

This extends the Codex ownership decisions retained by
[ADR 0004](0004-pi-native-workflows-and-judging.md). The linked-worktree rejection in
[ADR 0002](0002-native-hook-reconciliation-and-cancellation.md) remains for shared
installation, not user-wide personal installation. Pi judging follows
[ADR 0006](0006-pi-atomic-sdk-judging.md), independently of Codex scope.

## Options considered

- Reject personal scope: avoids duplicate dispatch but omits a public native scope.
- Silently remove project hooks when installing personal hooks: changes another scope
  without permission and cannot discover all projects on the machine.
- Resolve native targets centrally and reject known overlap: supports personal scope
  while preserving explicit ownership and acknowledging inventory limits.

## Decision

Use the existing installation-target resolution for install, init, doctor and uninstall.
Resolve Codex personal scope through CODEX_HOME or HOME/.codex, including relative and
tilde path normalization. Place hooks.json and the owned shell bridge there. Resolve
Rulecast from the running session's working directory, not the installation directory.
Keep workflow skills project-only; personal hook installation does not relocate
.agents/skills into a user directory.

Allow personal installation from linked worktrees because it does not write
main-checkout project hooks. Retain the shared-scope rejection before writes or
repository fetches. Diagnostics resolve the actual native source for each scope.

Reject known shared/personal overlaps before changing files. Search the current
project's relevant ancestor layers and known linked-worktree hook sources; do not claim
this inventories every other project. Ask users to remove the other scope explicitly,
rather than silently deleting it. Preserve foreign settings, foreign hooks and edited
protected artifacts. Native folder trust and /hooks review stay user-controlled;
Rulecast installation never writes a trust database or treats configured hooks as proof
of activation.

## Consequences

Personal hooks are user-wide, so adoption requires reviewing other projects for shared
bridges that cannot be discovered globally. Project skills still require shared
installation and obey protected-file ownership. Tests must isolate HOME, CODEX_HOME,
PI_CODING_AGENT_DIR and RULECAST_HOME.

Native smoke tests use the official Codex 0.177.4 process, ordinary PTY trust review and
loopback Responses SSE modeled on the tagged public fixtures. Native tools invoke the
installed bridge; tests do not substitute fabricated hook input. They cover both scopes,
patch refusal and retry budgets, postwrite citations, failed shell mutations, Stop
fixes, approved project workflow writes and thread-spawned child verification. They do
not prove global conflict discovery, every combined-change case, real OAuth or billing.
General read events, hosted-worker child metadata and a public no-tools judging policy
remain upstream gaps tracked in #104, not reasons to weaken isolation.

Public protocol references:

- [Codex Responses fixtures](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/core/tests/common/responses.rs)
- [Native worktree hook sources](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/config/src/loader/worktree_hooks_tests.rs)
