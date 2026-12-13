# 0001: Native Pi and Codex hook bridges

- Status: Superseded by [ADR 0003](0003-codex-native-workflows.md)
- Date: 2026-12-13

## Context

Rulecast needs the same agent-neutral pipeline to deliver findings inside Pi and
Codex without pretending their hook lifecycles match Claude Code. Installing
configuration cannot establish the host's approval or trust state.

## Options considered

- Reuse Claude Code settings and payloads: smaller, but loses native lifecycle and
  activation semantics.
- Build native bridges into the existing adapter seam: host-specific transport,
  parsing and delivery remain local, while planning and ownership stay shared.
- Add native workflow skills and authenticated model providers at the same time:
  larger scope with separate approval and credential requirements.

## Decision

Use native bridges behind the existing adapter interface: a generated Pi extension
and Codex command-hook script. Share install, init, uninstall and doctor planning.
Scope metadata distinguishes string-value extension references from command keys;
foreign references must keep a generated script alive after uninstall. Unsupported
scopes are rejected for every selected agent before any writes or repository fetches.

Both adapters are post-write only and declare no write-guard support. Pi settings
are launch-local; Codex discovers trusted ancestor project layers. Activation
messages require Pi project extension approval and Codex `/hooks` review, never
claiming trust was verified from settings. Defaults select detected agents, with
Claude Code alone as the fallback; universal `AGENTS.md` is not a Codex marker.

## Consequences

The shared pipeline remains host-neutral. Foreign settings survive round trips,
and each bridge can evolve against its host's contract independently. Generated
files are owned by installation, not edited manually.

The Pi contract targets 1.10.0. Codex targets source 0.177.4; the installed 0.166
runtime has not verified complete hook metadata. Native payload fixtures cover the
parser contract, not live activation. Codex shell-read tracking, subagent integration,
native workflow skills and authenticated Pi/Codex LLM providers are outside this
release. Future host changes require rechecking native event semantics and trust.

Linked-worktree installation restrictions and settlement cancellation are refined in
[ADR 0002](0002-native-hook-reconciliation-and-cancellation.md).

Codex discovery and trust semantics follow the
[official hooks documentation](https://developers.openai.com/codex/hooks).
