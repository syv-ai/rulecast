---
"@syv-ai/rulecast": minor
---

Every rule now records what enforces its convention, and `rulecast audit` proves it.

- **`rulecast audit`**: lists every rule by its layer of the enforcer ladder (structure, external, detector, judgment, guidance) and whether its examples prove its enforcer. `proven` needs at least one `bad` and one `good` example, both passing. It also lists the sections of the config's `conventions` doc that no enabled rule or `not_checked` entry covers. It audits the nearest config and every config below the directory. `--ci` runs every external check for real; without it, a passing external proof recorded earlier is reused. `--strict` also fails on unproven rules and uncovered sections.
- **`enforced_by`**: a rule can say what enforces its convention when no rulecast detector does. `external` is a check another tool runs, written as the project runs it; rulecast runs its examples through that tool but never runs it in the agent's turn. `structure` is an API or type change that makes the mistake impossible.
- **`provenance`**: a rule can record the correction it came from and why no higher layer of the ladder holds it. add-rule writes it.
- **`output: exit`** on the `command` detector: a non-zero exit is the finding, for a tool with no output to read. **`redact: true`** keeps a secrets scanner's source line out of `{{text}}`.
- `rulecast list`, `validate` and `test` show each rule's layer. `rulecast test` runs external rules' examples through their tool.
- add-rule and DRAFT-RULES climb the ladder: an API or type change first, then a check the project already runs, then a rulecast detector, then an `llm` rule, then a touch rule.

Breaking changes:

- The `linter` and `hook` detectors are removed. A rule using them fails to compile with "unknown detector "linter": removed in 0.22.0, use enforced_by: external". Record the check with `enforced_by: external`, or run the tool with a `command` rule.
- `rulecast init --linters` and `--hooks` are removed, with the `linters` and `hooks` fields of `init --format json`.
- `rulecast doctor` no longer reports hook rules that run on every change, or linter rules a pre-commit hook already covers.
- `context_by_rule` works only on `command` rules.
- The `python/no-silent-except` catalog rule and its package are removed.
- `rulecast run <id>`, `test <id> --against` and `test <id> --history` on an external or structure rule are a usage error rather than a clean run of nothing.
- The lens tells that used the linter detector now run their tools as `command` rules.
