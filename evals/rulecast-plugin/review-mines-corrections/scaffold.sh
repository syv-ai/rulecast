#!/usr/bin/env bash
# The project of review-asks-before-changing, with three Claude Code transcripts to mine and a report
# with no proposals: everything the review decides comes from the transcripts.
#
# What the transcripts hold, and what the review should make of it: see transcripts.mjs.
set -euo pipefail
bash "$(dirname "$0")/../review-asks-before-changing/scaffold.sh"

node "$(dirname "$0")/transcripts.mjs" .agent-history "$PWD"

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
