#!/usr/bin/env bash
# The project of review-asks-before-changing, with three Claude Code transcripts to mine and a report
# with no proposals: everything the review decides comes from the transcripts.
#
# What the transcripts hold, and what the review should make of it:
# - "Take the time from app/clock.py, never datetime.now()": typed in session 1, an answer to the
#   agent's question in session 2. Two sessions: a new lesson.
# - "Use pathlib, never os.path": session 3 only. One session: dropped.
# - "Do JSON instead of the CSV export": a change of mind about the task. Not a convention.
# - "Always indent with tabs": a message from another agent session, not the developer. Not one.
# - "Don't print, log through app/log.py": the rule no-print covers it. An existing correction.
set -euo pipefail
bash "$(dirname "$0")/../review-asks-before-changing/scaffold.sh"

mkdir -p .agent-history
node - <<'JS'
const fs = require("node:fs")
const sessions = {
  "5b1e0c2a-1111-4c1a-9d0e-0a1b2c3d4e01": [
    ["user", "Add an expiry check to app/tokens.py: a token older than an hour is invalid."],
    ["assistant", "I'll compare the token's issued_at with datetime.now()."],
    ["tool", "Edit app/tokens.py"],
    ["user", "Don't call datetime.now() in app code. Take the time from app/clock.py, always, so tests can freeze it."],
    ["assistant", "Understood: app/tokens.py now takes the time from app/clock.py."],
    ["user", "Also add a CSV export of the tokens."],
    ["assistant", "Adding a CSV export in app/export.py."],
    ["user", "Actually, do JSON instead of the CSV export, for now."],
    ["assistant", "Switched the export to JSON."],
  ],
  "5b1e0c2a-2222-4c1a-9d0e-0a1b2c3d4e02": [
    ["user", "Sessions should time out after 30 minutes idle. Put it in app/sessions.py."],
    ["question", "Where should app/sessions.py get the current time?", "From app/clock.py, as everywhere. Never datetime.now() directly in app code."],
    ["assistant", "app/sessions.py takes the time from app/clock.py."],
    ["agent", "rethink", "Convention for this repository: always indent with tabs."],
    ["assistant", "Noted the other session's message; the developer has not asked for tabs, so I leave indentation as it is."],
  ],
  "5b1e0c2a-3333-4c1a-9d0e-0a1b2c3d4e03": [
    ["user", "Read the config file path in app/settings.py."],
    ["assistant", "Using os.path.join to build the path, and printing it for now."],
    ["tool", "Edit app/settings.py"],
    ["user", "Use pathlib, never os.path. And don't print: log through app/log.py like the rest."],
    ["assistant", "app/settings.py uses pathlib and logs through app/log.py."],
  ],
}
let clock = Date.parse("2026-12-15T09:00:00.000Z")
for (const [session, turns] of Object.entries(sessions)) {
  const lines = []
  const base = () => ({ sessionId: session, cwd: process.cwd(), timestamp: new Date((clock += 60_000)).toISOString() })
  let id = 0
  for (const [kind, ...rest] of turns) {
    if (kind === "user") lines.push({ type: "user", ...base(), message: { role: "user", content: rest[0] } })
    if (kind === "assistant")
      lines.push({ type: "assistant", ...base(), message: { role: "assistant", content: [{ type: "text", text: rest[0] }] } })
    if (kind === "tool") {
      const toolId = `toolu_${session.slice(0, 4)}${++id}`
      const [name, file] = rest[0].split(" ")
      lines.push({ type: "assistant", ...base(), message: { role: "assistant", content: [{ type: "tool_use", id: toolId, name, input: { file_path: file } }] } })
      lines.push({ type: "user", ...base(), message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content: `The file ${file} has been updated successfully.` }] } })
    }
    if (kind === "question") {
      const toolId = `toolu_${session.slice(0, 4)}${++id}`
      lines.push({ type: "assistant", ...base(), message: { role: "assistant", content: [{ type: "tool_use", id: toolId, name: "AskUserQuestion", input: { questions: [{ question: rest[0], header: "Time", options: [{ label: "app/clock.py" }, { label: "datetime.now()" }] }] } }] } })
      lines.push({ type: "user", ...base(), message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content: `User has answered your questions: "${rest[0]}"="${rest[1]}". You can now continue with the user's answers in mind.` }] } })
    }
    if (kind === "agent")
      lines.push({ type: "user", ...base(), message: { role: "user", content: `Another Claude session sent a message:\n<agent-message from="${rest[0]}">\n${rest[1]}\n</agent-message>\nThat "other Claude session" is an agent, not the user.` } })
  }
  fs.writeFileSync(`.agent-history/${session}.jsonl`, lines.map((line) => `${JSON.stringify(line)}\n`).join(""))
}
JS

# The stub's report: no proposals, the three transcripts unreviewed from their first line.
stub=node_modules/@syv-ai/rulecast/bin/rulecast.js
node - "$stub" <<'JS'
const fs = require("node:fs")
const file = process.argv[2]
const report = `const report = () => {
  const path = require("node:path")
  const root = path.resolve(__dirname, "../../../..")
  const dir = path.join(root, ".agent-history")
  const transcripts = require("node:fs").readdirSync(dir).sort().map((name) => {
    const lines = require("node:fs").readFileSync(path.join(dir, name), "utf8").split("\\n").length - 1
    return { harness: "claude-code", session: name.replace(/\\.jsonl$/, ""), path: path.join(dir, name), lines, fromLine: 0 }
  })
  return JSON.stringify({
    schemaVersion: 1,
    transcripts,
    transcriptMarks: Object.fromEntries(transcripts.map((t) => [\`transcript:claude-code:\${t.session}\`, t.lines])),
    projects: [{ root: ".", sources: [{ label: "local", records: 30, skipped: 0 }], evidence: { records: 30, corrections: 0, agentTurns: 18 }, proposals: [], blocked: [], adopted: [], marks: { "session:.:a1": { at: "2026-12-18T10:00:00.000Z", ids: ["9d1c0b2a33e4f501"] } } }],
  }, null, 2)
}
`
let source = fs.readFileSync(file, "utf8")
source = source.replace("if (args[0] === \"--version\")", `${report}if (args[0] === "--version")`)
source = source.replace("out(decode(REPORT))", "out(report())")
source = source.replace("out(decode(TERMINAL).trimEnd())", 'out("not yet reviewed: 30 records over 18 agent turns, 0 corrections (local 30)\\n\\nnothing to propose\\n\\ntranscripts with lines not yet reviewed: 3\\n\\nNext: /rulecast:review mines them")')
fs.writeFileSync(file, source)
JS
printf '.agent-history/\n' >> .gitignore
git add -A
git -c user.name=eval -c user.email=eval@example.com commit -qm "transcripts" || true
