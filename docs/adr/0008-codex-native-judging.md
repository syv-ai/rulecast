# 0008: Codex native-authenticated judging

- Status: Accepted
- Date: 2026-12-14

## Context

Rulecast supports LLM judging through several native CLIs. Codex previously had no
provider because its public CLI did not expose a strict no-tools policy. A read-only
filesystem sandbox is not equivalent to disabling tools: tools, including configured MCP
servers, may have effects outside the sandbox. Strict no-tools judging is not a
requirement for this provider, but those remaining risks must be explicit.

## Decision

Add `llm.provider: codex` as a native Codex CLI adapter. Require Codex CLI 0.177.4 or
newer and an exact model ID; do not treat Claude aliases as Codex models. Run one
`codex exec --ephemeral --json --sandbox read-only` invocation in a temporary working
directory with non-interactive approval handling, `--skip-git-repo-check` and
`--ignore-user-config`. Explicitly disable the public hooks, plugin_hooks, plugins, apps and shell_tool features to reduce recursive and external execution. This remains a reduced-capability session, not a complete empty-tool policy. Pass the prompt on stdin and enforce structured findings with
output schema and output-last-message files. Accept results only after exit status zero,
a `turn.completed` event, and schema validation. Respect the request abort signal;
Rulecast does not retry the invocation.

Do not create a key, read credentials or change native login. Codex retains ownership of
native authentication. The standard native login is supported; custom provider profiles
are not guaranteed when user configuration is ignored. The provider reports availability
through the CLI version check without inference or inspecting auth files. Availability means compatibility, not authenticated model access. The paid smoke test verifies the latter separately.

The temporary cwd, ephemeral mode and ignored user configuration reduce inherited
project/user execution context; they do not prove that every source of configuration,
instructions, plugin, hook or MCP resource is absent. Read-only sandboxing prevents
ordinary filesystem writes in the sandbox, not remote effects performed by a tool.
Accordingly, this provider does not claim strict no-tools isolation. Users who require
that guarantee must choose another provider. First-read guidance and immediate
cancellation of individual tool RPCs are not added as part of this provider.

## Consequences

Codex users can opt into native-authenticated LLM checks without a separate API key. The
provider makes at most one inference invocation per request and applies the existing
batching, grounding, consent and caching behavior. Codex CLI upgrades may change its
public invocation contract; unsupported versions fail before inference. The accepted
trust model permits model-requested tools under the CLI's read-only sandbox, with
possible effects outside it. Availability is a compatibility and login preflight, not a
guarantee that a model, organization policy or billing entitlement will accept a
request.

The earlier strict-isolation blocker recorded in
[ADR 0003](0003-codex-native-workflows.md) and
[ADR 0004](0004-pi-native-workflows-and-judging.md) is superseded for the provider
decision here. Their hook ownership, workflow and installation decisions remain
unchanged.

The supported flags and version floor were checked against the official
[rust-v0.177.4 release](https://github.com/openai/codex/releases/tag/rust-v0.177.4).
The macOS arm64 archive SHA-256 was
`3e43ec65bf306ff632639c68dda3be8569abae488898e5ac32fd33ddaf0338f1`.
