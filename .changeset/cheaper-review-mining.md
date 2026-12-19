---
"@syv-ai/rulecast": minor
---

The review mines a condensed view of its sources instead of raw transcripts, and it now mines agent memories and docs as well as transcripts.

- `rulecast review --sources <report.json> [--source <id>]` prints what the report's sources say. For a transcript, it prints the developer's own words (what they typed, their answers to the agent's questions, and their feedback on a rejected tool call), each after the few things the agent did just before it. Tool output, subagent reports, other sessions' messages, notifications and compaction summaries are left out. On this repository, that cut two sessions of 2.5 MB and 3.7 MB to about 3,000 and 5,000 characters.
- Agent memories (Claude Code's `memory/` files) and doc sections are now sources too. The docs are where conventions usually live: `AGENTS.md`/`CLAUDE.md`, the contributing guide, the README at each config's root and decision records. A new config key, `review_docs`, lists any others. The configured conventions doc and any section a rule cites are left out. A doc section that states a convention no rule covers is a lesson on its own, and a memory counts as one session toward the two a lesson needs.
- `/rulecast:review` mines the whole projection with one miner, in batches only when it is over `sourceBudget`, instead of at least two subagents per transcript. With more than 10 new lessons, it puts them on the conventions review page instead of asking about each in the chat. Adopted lessons are written into the conventions doc and get their rules drafted as a batch, as in the conventions interview, instead of going one at a time through `/rulecast:add-rule`.

Breaking changes:

- The review report's `schemaVersion` is 2. `sources[]`, `sourceMarks` and `sourceBudget` replace `transcripts[]` and `transcriptMarks`. A memory or doc section is marked by a hash of its content (`content:<hash>` → `true`); transcripts keep their line cursors.
- `Adapter` has two new required port fields: `readTranscript` (what a transcript says between two lines) and `listMemories`. Set each to `null` when the agent has none.
