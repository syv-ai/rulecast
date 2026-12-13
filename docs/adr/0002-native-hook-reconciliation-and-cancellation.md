# 0002: Native hook reconciliation and cancellation

- Status: Accepted
- Date: 2026-12-13

## Context

Codex 0.177.4 completes intercepted shell patches as `apply_patch`, with the shell
call in `parent_tool_use_id`, instead of sending a Bash completion. Its project
hook sources in linked worktrees are corresponding main-checkout directories,
even when worktree-local hooks exist. Pi 1.10.0 exposes `ExtensionContext.signal`
only while streaming; it is undefined at `agent_before_settle`.

## Options considered

- Install Codex hooks into another checkout automatically: supports worktrees but
  silently changes directories outside the requested installation location.
- Reject Codex installation from linked worktrees and name the main-checkout
  directory: preserves explicit write scope while doctor resolves actual sources.
- Wait for a Pi settlement signal: no such public contract exists in 1.10.0.
- Listen to native terminal input during settlement: supports interactive Escape
  cancellation without overriding shortcuts, but cannot observe RPC abort.

## Decision

Reject native Codex install/init in linked worktrees before writes or repository
fetches. Resolve doctor hook reads to the corresponding main-checkout directory,
including ancestor layers. Uninstall stays local and preserves generated artifacts
whenever surviving settings reference their literal paths, independently of hook
ownership. Intercepted patch completion closes the parent shell receipt and runs
normal shell-after detection immediately; its patch command is retained as metadata.

Pi settlement owns a local abort controller. A temporary `onTerminalInput` listener
aborts the child and calls public `ctx.abort()` on Escape, returning no input
transformation so the host still handles the key. Unsubscribe after completion and
relay any available host signal. Empty successful hook stdout is no delivery.

## Consequences

RPC abort prevents host continuation but the public extension interface cannot
cancel the settlement child: the host awaits the handler, bounded by the bridge's
120-second timeout. No runtime patch or invented global signal is used. Interactive
Escape cancellation is tested through installed extensions and fake public host
interfaces, not live approval or authenticated sessions.

Codex source verification uses the official [tagged worktree hook tests][hooks],
especially `linked_worktree_project_layers_keep_worktree_config_but_use_root_repo_hooks`.
Pi cancellation follows its installed 1.10.0 public extension types and host
`_runBeforeSettleBoundary` behavior; the private host method is inspected, not called
or modified by the extension.

[hooks]:
  https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/config/src/loader/worktree_hooks_tests.rs
