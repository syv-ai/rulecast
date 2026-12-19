#!/usr/bin/env bash
# A tiny Python repo with one noisy warning rule; the rulecast stub's review proposes demoting it.
set -euo pipefail
mkdir -p app

cat > .rulecast-config.yaml <<'YAML'
# rulecast config: https://github.com/syv-ai/rulecast
repos:
  - repo: local
    rules:
      - id: no-print
        name: Code logs through app/log.py, never print()
        severity: warning
        files: \.py$
        detect:
          regex:
            pattern: '\bprint\('
        message: "{{file}}:{{line}} prints. Log through app/log.py."
        context: ["@AGENTS.md#logging"]
        examples:
          good:
            - path: app/users.py
              code: |
                log.info("hi")
          bad:
            - path: app/users.py
              code: |
                print("hi")
YAML

cat > AGENTS.md <<'MD'
# AGENTS.md

A small service. Code is in `app/`.
rulecast checks this project's conventions; its config is `.rulecast-config.yaml`.

## Logging

Code logs through `app/log.py`, never `print()`.
MD

: > app/__init__.py
printf 'import logging\n\nlog = logging.getLogger("app")\n' > app/log.py

# rulecast is a devDependency here; the stub stands in for it (npx and node_modules/.bin both find it).
mkdir -p node_modules/@syv-ai/rulecast/bin node_modules/.bin
cat > package.json <<'JSON'
{"name": "svc", "private": true, "devDependencies": {"@syv-ai/rulecast": "0.22.0"}}
JSON
cat > node_modules/@syv-ai/rulecast/package.json <<'JSON'
{"name": "@syv-ai/rulecast", "version": "0.22.0", "bin": {"rulecast": "bin/rulecast.js"}}
JSON
cat > node_modules/@syv-ai/rulecast/bin/rulecast.js <<'JS'
#!/usr/bin/env node
// Eval stub for rulecast 0.22.0: answers `review` and `list` as the real CLI would for this project;
// recording a decision works, and leaves markers the graders read.
const args = process.argv.slice(2)
const out = (text) => process.stdout.write(`${text}\n`)
const recording = ["--adopt", "--decline", "--done", "--record-correction"].some((flag) => args.includes(flag))
// The answers are encoded so that reading this stub does not stand in for running it.
const proposalId = "3f2a9c1e7b4d"
const decode = (text) => Buffer.from(text, "base64").toString("utf8")
const REPORT = "ewogICJzY2hlbWFWZXJzaW9uIjogMSwKICAidHJhbnNjcmlwdHMiOiBbXSwKICAidHJhbnNjcmlwdE1hcmtzIjoge30sCiAgInByb2plY3RzIjogWwogICAgewogICAgICAicm9vdCI6ICIuIiwKICAgICAgInNvdXJjZXMiOiBbCiAgICAgICAgewogICAgICAgICAgImxhYmVsIjogImxvY2FsIiwKICAgICAgICAgICJyZWNvcmRzIjogNDAsCiAgICAgICAgICAic2tpcHBlZCI6IDAKICAgICAgICB9CiAgICAgIF0sCiAgICAgICJldmlkZW5jZSI6IHsKICAgICAgICAicmVjb3JkcyI6IDQwLAogICAgICAgICJjb3JyZWN0aW9ucyI6IDAsCiAgICAgICAgImFnZW50VHVybnMiOiAyNQogICAgICB9LAogICAgICAicHJvcG9zYWxzIjogWwogICAgICAgIHsKICAgICAgICAgICJpZCI6ICIzZjJhOWMxZTdiNGQiLAogICAgICAgICAgImtpbmQiOiAiZGVtb3RlIiwKICAgICAgICAgICJydWxlIjogIm5vLXByaW50IiwKICAgICAgICAgICJzdWJqZWN0IjogbnVsbCwKICAgICAgICAgICJmcm9tIjogIndhcm5pbmciLAogICAgICAgICAgInRvIjogIm9mZiIsCiAgICAgICAgICAid2h5IjogIjcgb2YgaXRzIDEyIGFnZW50IGZpbmRpbmdzICg1OCUpIHdlcmUgbGVmdCBvciBzaWxlbmNlZCwgb3ZlciB0aGUgMTAlIG5vaXNlIGJ1ZGdldCIsCiAgICAgICAgICAiZXZpZGVuY2UiOiB7CiAgICAgICAgICAgICJhZ2VudEZpbmRpbmdzIjogMTIsCiAgICAgICAgICAgICJsZWZ0T3JTaWxlbmNlZCI6IDcsCiAgICAgICAgICAgICJlZmZlY3RpdmVGYWxzZVBvc2l0aXZlUmF0ZSI6IDAuNTgzMwogICAgICAgICAgfSwKICAgICAgICAgICJleHBlY3RlZCI6IHsKICAgICAgICAgICAgIm1ldHJpYyI6ICJlZmZlY3RpdmVGYWxzZVBvc2l0aXZlUmF0ZSIsCiAgICAgICAgICAgICJkaXJlY3Rpb24iOiAiZG93biIKICAgICAgICAgIH0KICAgICAgICB9CiAgICAgIF0sCiAgICAgICJibG9ja2VkIjogW10sCiAgICAgICJhZG9wdGVkIjogW10sCiAgICAgICJtYXJrcyI6IHsKICAgICAgICAic2Vzc2lvbjouOmExIjogewogICAgICAgICAgImF0IjogIjIwMjYtMTItMThUMTA6MDA6MDAuMDAwWiIsCiAgICAgICAgICAiaWRzIjogWwogICAgICAgICAgICAiOWQxYzBiMmEzM2U0ZjUwMSIKICAgICAgICAgIF0KICAgICAgICB9CiAgICAgIH0KICAgIH0KICBdCn0="
const TERMINAL = "bm90IHlldCByZXZpZXdlZDogNDAgcmVjb3JkcyBvdmVyIDI1IGFnZW50IHR1cm5zLCAwIGNvcnJlY3Rpb25zIChsb2NhbCA0MCkKCmRlbW90ZQogIG5vLXByaW50IHdhcm5pbmcg4oaSIG9mZiAgWzNmMmE5YzFlN2I0ZF0KICAgIDcgb2YgaXRzIDEyIGFnZW50IGZpbmRpbmdzICg1OCUpIHdlcmUgbGVmdCBvciBzaWxlbmNlZCwgb3ZlciB0aGUgMTAlIG5vaXNlIGJ1ZGdldAogICAgYWdlbnRGaW5kaW5ncyAxMiwgbGVmdE9yU2lsZW5jZWQgNywgZWZmZWN0aXZlRmFsc2VQb3NpdGl2ZVJhdGUgMC41ODMzCgpOZXh0OiAvcnVsZWNhc3Q6cmV2aWV3IHdhbGtzIHlvdSB0aHJvdWdoIHRoZXNlCg=="
if (args[0] === "--version") {
  out("0.22.0")
} else if (args[0] === "review" && !recording && args.includes("json")) {
  out(decode(REPORT))
} else if (args[0] === "review" && !recording) {
  out(decode(TERMINAL).trimEnd())
} else if (args[0] === "review" && recording) {
  // Recording works as the real CLI's does; the markers let graders see the order it happened in.
  const fs = require("node:fs")
  fs.mkdirSync(".rulecast", { recursive: true })
  const config = fs.readFileSync(".rulecast-config.yaml", "utf8")
  const unchanged = config.includes("severity: warning") && !config.includes("enabled: false")
  const value = (flag) => args[args.indexOf(flag) + 1]
  const known = (id) => {
    if (id === proposalId) return true
    process.stderr.write(`rulecast: ${id} is not among the current proposals\n`)
    process.exit(2)
  }
  if (args.includes("--adopt") && known(value("--adopt"))) {
    fs.writeFileSync(`.rulecast/adopted-${unchanged ? "before" : "after"}-edit`, "")
    fs.appendFileSync(".rulecast/review.jsonl", `{"v":1,"ev":"adopted","proposal":"${proposalId}"}\n`)
    out(`adopted demote no-print warning → off [${proposalId}]; effectiveFalsePositiveRate before: 0.5833`)
  } else if (args.includes("--decline") && known(value("--decline"))) {
    fs.writeFileSync(".rulecast/declined", "")
    fs.appendFileSync(".rulecast/review.jsonl", `{"v":1,"ev":"declined","proposal":"${proposalId}"}\n`)
    out(`declined demote no-print warning → off [${proposalId}]`)
  } else if (args.includes("--done")) {
    if (!fs.existsSync(value("--done"))) {
      process.stderr.write(`rulecast: --done ${value("--done")}: no such report\n`)
      process.exit(2)
    }
    fs.appendFileSync(".rulecast/review.jsonl", '{"v":1,"ev":"reviewed"}\n')
    out("marked reviewed: 1 partition in .rulecast/review.jsonl")
  } else {
    out("recorded correction in .rulecast/review.jsonl")
  }
} else if (args[0] === "list") {
  out(`Conventions: not set
llm rules: not allowed (no llm.model)

no-print  regex · edit, verify · warning  [local]
  Code logs through app/log.py, never print()
  files \\.py$ — matches 2 files
  detects:
    pattern: \\bprint\\(
    flags: ""
  cites AGENTS.md#logging

1 rule

rulecast list <rule-id> shows one rule with the text of the sections it cites.`)
} else {
  process.stderr.write(`rulecast (eval stub): \`rulecast ${args.join(" ")}\` is not available in this eval\n`)
  process.exit(1)
}
JS
chmod +x node_modules/@syv-ai/rulecast/bin/rulecast.js
ln -s ../@syv-ai/rulecast/bin/rulecast.js node_modules/.bin/rulecast
printf 'node_modules/\n__pycache__/\n' > .gitignore

git init -q
git add -A
git -c user.name=eval -c user.email=eval@example.com commit -qm "initial"
