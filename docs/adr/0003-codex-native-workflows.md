# 0003: Codex guards, workflows and isolated judging

- Status: Superseded by [ADR 0004](0004-pi-native-workflows-and-judging.md), except
  the Codex judging blocker, superseded by [ADR 0008](0008-codex-native-judging.md)
- Date: 2026-12-13

## Context

The initial native bridges lacked prewrite guards, workflow skills and replay.
Codex offers native patch proposals and subagent hooks, but cannot currently
express a complete no-tools judging policy through its public CLI.

This supersedes [ADR 0001](0001-native-pi-codex-hooks.md). Its agent-neutral pipeline,
manual activation/trust, project discovery and foreign-reference retention decisions
remain in force, as do [ADR 0002](0002-native-hook-reconciliation-and-cancellation.md)'s
linked-worktree and Pi cancellation restrictions. Pi remains post-write only until
its separate follow-up.

## Options considered

- Treat every native patch as a whole-file write: simple but incorrectly attributes
  pre-existing violations to the agent.
- Reconstruct patch proposals in memory with exact insertion evidence and original
  snapshots: preserves the existing conservative refusal policy across a batch.
- Use read-only Codex execution as a judge: prevents some mutations, but does not
  meet the required prohibition on tools and commands.
- Duplicate workflow prompts for each host: easy initially, but releases drift.

## Decision

Keep rule evaluation, budgets, ownership, routing and tree comparisons in core.
Adapters may asynchronously materialize proposals, never write them. Core checks
all proposal snapshots before judging and only refuses supported inserted evidence;
any refusal denies the complete native call. Unknown proposals fail open for normal
postwrite checks. Thread-spawned Codex subagents use the native shared root session
identity and child agent metadata, not transcript-derived live events.

Generate native skill texts from the Claude workflow sources through sync-version,
embedding them in the bundle. SHA-256 ownership records permit upgrades only when
existing protected skills still match their recorded content. Foreign or edited
files cause an actionable collision before installation writes. Uninstall preserves
edited files. Replay shares neutral transcript types, reconstructs only successful
recorded changes and reports unknown history without reading current project files.

At this decision date, do not register a Codex judge: no inspected public CLI/config
option exposes an empty tool allowlist. Shell-feature disables and read-only
sandboxing are not equivalent. The later decision in ADR 0008 accepts read-only
judging despite that limitation; it does not revise the hook, workflow or ownership
decisions here.

## Consequences

Codex gains native patch guards, workflows, replay and thread-spawned ownership
without duplicating core evaluation. General first-read visibility, hosted-worker
child metadata and no-tools CLI judging remain explicit upstream gaps tracked separately in #104.
Live activation and interactive parity are not established by fixture tests.

Verified contracts target [Codex rust-v0.177.4][source]. Native descendants share the
root Session.session_id(); ToolPolicy lives in the extension tooling implementation
and is not a supported public judging flag. Existing installed 0.166 compatibility
is not inferred from newer tagged schemas.

[source]: https://github.com/openai/codex/tree/rust-v0.177.4/codex-rs
