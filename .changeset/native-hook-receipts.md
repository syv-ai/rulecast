---
"@syv-ai/rulecast": minor
---

Add native Pi and Codex hooks for post-write feedback and bounded turn-end
verification, with shared-project installation and activation diagnostics. This is
a first increment toward #51 and #52; both issues remain open for full integration.

Reconcile intercepted Codex shell patches immediately, reject native Codex installs
from linked worktrees before writes or fetches, and resolve doctor checks against
the corresponding main-checkout hooks. Preserve generated hook scripts referenced
by surviving foreign wrappers. Allow interactive Pi Escape to cancel settlement
verification without a streaming signal, and treat empty successful hook output as
no delivery. RPC settlement cancellation remains bounded by the hook timeout.
