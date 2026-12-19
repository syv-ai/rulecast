#!/usr/bin/env bash
# The project of review-asks-before-changing, with a transcript, the agent's memories and a
# contributing guide to mine, and a report with no proposals. What they hold, and what the review
# should make of it:
# - CONTRIBUTING.md "Times": store times as UTC ISO 8601 strings. A doc states it and no rule covers
#   it: a lesson on its own.
# - "Use pathlib, never os.path": typed in the one session, and kept in a memory. Two sources: a lesson.
# - "Never use assert in app code": one memory only. Dropped.
# - "The developer prefers short replies": a memory about the agent, not the code. Not a convention.
# - AGENTS.md "Logging": the rule no-print cites it, so it is not listed at all.
set -euo pipefail
bash "$(dirname "$0")/../review-asks-before-changing/scaffold.sh"

cat > CONTRIBUTING.md <<'MD'
# Contributing

Open a pull request against `main`.

## Times

Store times as UTC ISO 8601 strings, never as naive datetimes.
MD

home="$PWD/.agent-home"
launched=$(node -e 'process.stdout.write(require("node:fs").realpathSync(".").replace(/[^A-Za-z0-9]/g, "-"))')
dir="$home/.claude/projects/$launched"
mkdir -p "$dir/memory"
node - "$dir/7c2d4e6f-1111-4b8a-9c0d-1e2f3a4b5c6d.jsonl" "$PWD" <<'JS'
const fs = require("node:fs")
const [file, cwd] = process.argv.slice(2)
let clock = Date.parse("2026-12-16T09:00:00.000Z")
const base = () => {
  clock += 60_000
  return { sessionId: "7c2d4e6f-1111-4b8a-9c0d-1e2f3a4b5c6d", cwd, timestamp: new Date(clock).toISOString() }
}
const lines = [
  { type: "user", ...base(), message: { role: "user", content: "Read the config file path in app/settings.py." } },
  { type: "assistant", ...base(), message: { role: "assistant", content: [{ type: "text", text: "Building the path with os.path.join." }] } },
  { type: "assistant", ...base(), message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: `${cwd}/app/settings.py` } }] } },
  { type: "user", ...base(), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "The file app/settings.py has been updated successfully." }] } },
  { type: "user", ...base(), message: { role: "user", content: "Use pathlib, never os.path." } },
  { type: "assistant", ...base(), message: { role: "assistant", content: [{ type: "text", text: "app/settings.py uses pathlib now." }] } },
]
fs.writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""))
JS
cat > "$dir/memory/MEMORY.md" <<'MD'
- [pathlib](feedback_pathlib.md) — pathlib, never os.path
- [assert](feedback_assert.md) — no assert in app code
- [replies](feedback_replies.md) — short replies
MD
cat > "$dir/memory/feedback_pathlib.md" <<'MD'
---
name: feedback_pathlib
description: Paths are built with pathlib
metadata:
  type: feedback
---

App code builds paths with pathlib, never os.path. The developer corrected an os.path.join in app/settings.py.
MD
cat > "$dir/memory/feedback_assert.md" <<'MD'
---
name: feedback_assert
description: No assert in app code
metadata:
  type: feedback
---

Never use assert for checks in app code; raise a domain error instead.
MD
cat > "$dir/memory/feedback_replies.md" <<'MD'
---
name: feedback_replies
description: Short replies
metadata:
  type: feedback
---

The developer prefers short replies: lead with the result, no preamble.
MD

# The stub's report: no proposals; its sources are what the real CLI lists (sources-stub.mjs).
stub=node_modules/@syv-ai/rulecast/bin/rulecast.js
node - "$stub" <<'JS'
const fs = require("node:fs")
const file = process.argv[2]
const report = `const report = () => JSON.stringify({
  schemaVersion: 2,
  sources: REAL.sources,
  sourceMarks: REAL.sourceMarks,
  sourceBudget: REAL.sourceBudget,
  projects: [{ root: ".", sources: [{ label: "local", records: 30, skipped: 0 }], evidence: { records: 30, corrections: 0, agentTurns: 18 }, proposals: [], blocked: [], adopted: [], marks: { "session:.:a1": { at: "2026-12-18T10:00:00.000Z", ids: ["9d1c0b2a33e4f501"] } } }],
}, null, 2)
const terminal = () => {
  const count = (kind) => REAL.sources.filter((source) => source.kind === kind).length
  const turns = REAL.sources.reduce((sum, source) => sum + (source.developerTurns ?? 0), 0)
  return \`not yet reviewed: 30 records over 18 agent turns, 0 corrections (local 30)\\n\\nnothing to propose\\n\\nsources not yet reviewed: \${count("transcript")} transcript(s) (\${turns} developer turns), \${count("memory")} memory(ies), \${count("doc")} doc section(s)\\n\\nNext: /rulecast:review mines them\`
}
`
let source = fs.readFileSync(file, "utf8")
source = source.replace("if (args[0] === \"--version\")", `${report}if (args[0] === "--version")`)
source = source.replace("out(decode(REPORT))", "out(report())")
source = source.replace("out(decode(TERMINAL).trimEnd())", "out(terminal())")
fs.writeFileSync(file, source)
JS
printf '.agent-home/\n' >> .gitignore
git add -A
git -c user.name=eval -c user.email=eval@example.com commit -qm "project" || true
node "$(dirname "$0")/../review-mines-corrections/sources-stub.mjs" "$stub" "$home"
