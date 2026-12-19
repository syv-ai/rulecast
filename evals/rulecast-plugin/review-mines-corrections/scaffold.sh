#!/usr/bin/env bash
# The project of review-asks-before-changing, with three Claude Code transcripts to mine and a report
# with no proposals: everything the review decides comes from the transcripts.
#
# What the transcripts hold, and what the review should make of it: see transcripts.mjs.
set -euo pipefail
bash "$(dirname "$0")/../review-asks-before-changing/scaffold.sh"

# The transcripts where Claude Code keeps them, under a home of the eval's own.
home="$PWD/.agent-home"
launched=$(node -e 'process.stdout.write(require("node:fs").realpathSync(".").replace(/[^A-Za-z0-9]/g, "-"))')
node "$(dirname "$0")/transcripts.mjs" "$home/.claude/projects/$launched" "$PWD"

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
`
let source = fs.readFileSync(file, "utf8")
source = source.replace("if (args[0] === \"--version\")", `${report}if (args[0] === "--version")`)
source = source.replace("out(decode(REPORT))", "out(report())")
const terminal = `const terminal = () => {
  const count = (kind) => REAL.sources.filter((source) => source.kind === kind).length
  const turns = REAL.sources.reduce((sum, source) => sum + (source.developerTurns ?? 0), 0)
  return \`not yet reviewed: 30 records over 18 agent turns, 0 corrections (local 30)\\n\\nnothing to propose\\n\\nsources not yet reviewed: \${count("transcript")} transcript(s) (\${turns} developer turns), \${count("memory")} memory(ies), \${count("doc")} doc section(s)\\n\\nNext: /rulecast:review mines them\`
}
`
source = source.replace("if (args[0] === \"--version\")", `${terminal}if (args[0] === "--version")`)
source = source.replace("out(decode(TERMINAL).trimEnd())", "out(terminal())")
fs.writeFileSync(file, source)
JS
printf '.agent-home/\n' >> .gitignore
git add -A
git -c user.name=eval -c user.email=eval@example.com commit -qm "project" || true
node "$(dirname "$0")/sources-stub.mjs" "$stub" "$home"
