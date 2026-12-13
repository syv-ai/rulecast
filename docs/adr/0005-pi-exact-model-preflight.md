# 0005: Constrain Pi judging before inference

- Status: Superseded for judging by [ADR 0006](0006-pi-atomic-sdk-judging.md);
  replay decisions retained
- Date: 2026-12-13

## Context

[ADR 0004](0004-pi-native-workflows-and-judging.md)'s isolated judge must not
send approved source to a different provider or a fuzzy model match. Pi 1.10.0
accepts `provider/id` as a hint: native authentication can favor another
provider whose literal model ID equals the whole string. The public CLI has no
exact-only model flag.

## Options considered

- Check the session header after inference: too late to prevent disclosure.
- Import the private resolver or inspect credentials: unsupported and violates
  native authentication ownership.
- Constrain the provider and preflight the public model table without a prompt:
  rejects unavailable exact identifiers before any inference process starts.

## Decision

Require an explicit `provider/model` identifier, splitting only its first slash.
Run `--list-models` without a search pattern or prompt in the same disposable cwd
and authentication environment as inference, with every discovery/tool isolation
flag from ADR 0004. Accept only the public six-column table containing the exact,
case-sensitive provider and model ID; fail closed on missing, ambiguous or
unparseable evidence. Resolve relative and tilde `PI_CODING_AGENT_DIR` against the
original request cwd and HOME before either child starts. Never inspect auth files.

Then pass both `--provider provider` and `--model provider/model`. Retaining the
qualification is intentional: inside the constrained provider pool, Pi's named
exact ID wins over literal whole-string IDs and fuzzy matches. Bare IDs can
otherwise collide with that same provider's prefix when model IDs contain slashes.
The exact row preflight prevents ordinary fuzzy or custom-ID fallback.

Verified against the public [v1.10.0 resolver][resolver]: `resolveCliModel` sets
the provider constraint; `resolveModelReference` filters the pool before
`selectReference` prioritizes the named exact ID. The public [listing][listing]
prints provider and model ID first, followed by context, max-out, thinking and
images, with two-space padded columns. In [main.ts][main], lines 982–986 list
models and exit before reading piped input or preparing the initial message.
Listing performs availability/auth discovery, not model inference.

## Consequences

Judging adds one prompt-free CLI startup and fails closed if native availability
cannot establish the exact pair. Unqualified names and provider IDs containing
slashes are unsupported; model IDs may contain slashes. Changed table formats or
ANSI-decorated tables fail closed. Native settings/catalog changes between the two
processes remain a race; no public atomic exact-only invocation is available.
The provider constraint still prevents fallback to another provider. No private
SDK imports, guessed flags, credential reads or paid verification calls are used.

Replay also shares lexical native path normalization with live events and uses the
request environment for tilde expansion. Failed or aborted mutations invalidate
recorded baselines without judging the failed attempt; later unknown changes are
counted rather than attributed to stale content. Historical source is never read
from today's filesystem.

[resolver]: https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/model-resolver.ts
[listing]: https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/cli/list-models.ts
[main]: https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/main.ts#L982-L999
