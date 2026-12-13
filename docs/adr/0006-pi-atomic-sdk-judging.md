# 0006: Atomic exact-model Pi judging through the public SDK

- Status: Accepted
- Date: 2026-12-13

## Context

The two-process CLI preflight in [ADR 0005](0005-pi-exact-model-preflight.md)
leaves a catalog-change race between checking an exact identifier and resolving
it again for inference. Public Pi 1.10.0 exposes a full-control SDK that accepts
an already selected model object. Rulecast must keep supporting Node 20 without
importing Pi's newer-runtime dependencies into its own process.

## Options considered

- Retain the CLI table preflight: human-readable output and a second model
  resolution cannot establish atomic exact selection.
- Import private resolvers or export native credentials: unsupported and violates
  native authentication ownership.
- Run the installed public SDK in a disposable Node child: preserves native auth,
  explicit model selection and resource isolation without a parent runtime upgrade.

## Decision

Supersede ADR 0005's judging implementation; its replay decisions remain unchanged.
Verify the installed `@earendil-works/pi-coding-agent` package, version and public
CLI entry, rejecting wrappers unless `RULECAST_PI_CLI` names that installed entry.
Resolve the SDK from the manifest's explicit root import export, not a private
filename. Verify external Node >=22.19.0 before sending the prompt to a child.
The parent never imports Pi. Embed the worker source in Rulecast's bundle and run
it with Node's module eval, dynamically importing only the verified root URL.

Normalize HOME and relative or tilde PI_CODING_AGENT_DIR against the original cwd
before entering a disposable cwd. Preserve native authentication/model scope and
environment. Let public `ModelRuntime.create({ allowModelNetwork: false })` own
native authentication and configured built-in providers; never inspect, copy or
export credentials. Split the requested identifier at its first slash, find the
case-sensitive provider and complete model ID in `getAvailable()`, and pass that
same object to `createAgentSession` before any prompt. Missing exact models fail
without inference. There is no CLI preflight or fuzzy fallback.

Use the implemented public `ResourceLoader` interface from Pi's full-control SDK
example: empty extensions with a fresh extension runtime, empty skills, prompts,
themes and context documents, a replacement system prompt and no append prompts
or resource sources. Its reload and extension hooks discover nothing. Supply
`tools: []`, `customTools: []`, in-memory settings and an in-memory session.
Disable compaction, native retry and cache warming. Disable prompt expansion.
The public SDK specifies that an empty tool allowlist also disables MCP; the
factory does not independently discover MCP outside the supplied loader and
empty extension runtime. Assert the exact session model and empty active tool
set before inference. Abort unexpected assistant tool calls before another loop;
no executable tool is enabled.

Accept only the final successful assistant text after non-aborted native
settlement and idle completion. Error, abort, tool-use, length, incomplete or
schema-invalid responses remain visible failures. The parent validates findings
with the existing response schema; consent, batching, grounding, cache and budget
policy are unchanged.

Pi opts into bounded cancellation in the generic child runner: send SIGTERM,
escalate to SIGKILL after 200 ms, and await process close before removing scratch
space and rejecting. Claude Code and OpenCode keep their existing runner behavior.

## Consequences

Exact model availability and selection now share one runtime and one model object;
a later catalog mutation cannot cause a second fuzzy resolution. Native
extension-only providers remain unavailable. Pi's public SDK and resource-loader
contract are a compatibility dependency, while Rulecast's public provider
interface and Node 20 support remain unchanged. Unsupported external runtimes
and absent public SDK exports are reported as unavailable before SDK import.

Provider tests exercise the public provider interface with a synthetic public SDK,
including exact collisions, slash IDs, catalog mutation, resource suppression,
native scope, failure, cancellation and cleanup. Actual installed-SDK smoke
validation uses isolated temporary native homes and a local fake provider, never
live credentials or paid requests. Future SDK upgrades must preserve these
full-control and empty-tool/MCP guarantees.
