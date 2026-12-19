---
"@syv-ai/rulecast": patch
---

`rulecast review --done` marks the session running the review to its end, so the review's own turns (its subagents' reports of what they mined) are never mined as evidence by the next review. The report flags that session with `running: true` (Claude Code only, from `CLAUDE_CODE_SESSION_ID`). The review skill says what `lines` is, where the developer's words are in a transcript, and why one mention does not make a lesson.
