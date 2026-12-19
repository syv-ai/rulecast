#!/usr/bin/env node
// Gives a review eval's rulecast stub the real CLI's sources: `node sources-stub.mjs <stub> <home>`, run in
// the eval project after its transcripts and memories are under <home>/.claude.
//
// It runs this repository's rulecast from source, as the developer's machine would, and puts what it
// printed into the stub as `REAL`: the report's `sources`, `sourceMarks` and `sourceBudget`, for the
// case's crafted report to carry, and what `review --sources` prints for every source and for each one. So
// the eval exercises the real projection, while the stub still answers without the CLI at run time.
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

const [stub, home] = process.argv.slice(2)
if (!stub || !home) {
  process.stderr.write("usage: node sources-stub.mjs <stub> <home>\n")
  process.exit(2)
}
const here = path.dirname(new URL(import.meta.url).pathname)
const repo = execFileSync("git", ["-C", here, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim()
const cli = (...args) =>
  execFileSync(
    path.join(repo, "packages/rulecast/node_modules/.bin/tsx"),
    [path.join(repo, "packages/rulecast/src/cli.ts"), ...args],
    {
      encoding: "utf8",
      env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, ".claude"), CLAUDE_CODE_SESSION_ID: "" },
    },
  )

const report = JSON.parse(cli("review", "--format", "json"))
const saved = path.join(home, "report.json")
fs.writeFileSync(saved, JSON.stringify(report))
const real = {
  sources: report.sources,
  sourceMarks: report.sourceMarks,
  sourceBudget: report.sourceBudget,
  all: cli("review", "--sources", saved),
  byId: Object.fromEntries(report.sources.map(({ id }) => [id, cli("review", "--sources", saved, "--source", id)])),
}
const encoded = Buffer.from(JSON.stringify(real)).toString("base64")

let source = fs.readFileSync(stub, "utf8")
source = source.replace(
  'if (args[0] === "--version")',
  `const REAL = JSON.parse(Buffer.from("${encoded}", "base64").toString("utf8"))
if (args[0] === "review" && args.includes("--sources")) {
  const ids = args.flatMap((arg, index) => (arg === "--source" ? [args[index + 1]] : []))
  const unknown = ids.filter((id) => !(id in REAL.byId))
  if (unknown.length > 0) {
    process.stderr.write(\`rulecast: --source: \${unknown.join(", ")} not in the report\\n\`)
    process.exit(2)
  }
  process.stdout.write(ids.length === 0 ? REAL.all : ids.map((id) => REAL.byId[id]).join("\\n"))
} else if (args[0] === "--version")`,
)
fs.writeFileSync(stub, source)
