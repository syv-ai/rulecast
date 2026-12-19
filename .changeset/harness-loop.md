---
"@syv-ai/rulecast": minor
---

The harness loop: findings from every runtime become proposals the developer decides, and `stats` shows whether the harness got stronger.

- **`/rulecast:review`** (also `$rulecast-review` in Codex and `/skill:rulecast-review` in Pi): walks the developer through a review. It mines this workspace's agent transcripts for corrections (a new lesson needs two separate slices of history), puts each proposal and lesson to the developer one at a time, hands adopted lessons to `/rulecast:add-rule`, records the decisions, and shows the diff to commit. It never commits.
- **`rulecast review`**: proposals from the evidence since the last review, computed on demand: repair (a broken or unproven proof, a rule that does not compile, an uncovered conventions section, a missing conventions doc), demote (over the 10% noise budget), promote (`warning` → `error` when findings get fixed, near-zero are left or silenced and the project has none; `candidate` → `warning` once audit proves it) and graduate (to a stronger layer). A promotion to `error` blocked by existing instances, or by instances it cannot count, is listed under `blocked` with what blocks it, for information; `--adopt` refuses it, `--decline` hides it for good. `--adopt`, `--decline`, `--record-correction` and `--done` record decisions in `.rulecast/review.jsonl`, an append-only log to commit; adopted proposals show whether they held. `--format json` is documented in `agents/reference/output.md`. It never edits a config.
- **`severity: candidate`**: a rule that delivers nothing on any path and is only backtested: `rulecast test <id>`, `test <id> --history` and `audit` measure it. Promoting it is one word.
- **`rulecast run --records <dir>`** writes the run's findings records as one content-addressed file per run (`findings-<hash>.jsonl`), for a CI artifact or a cloud volume; `--records-session <id>` names the session, stored as `run:<id>` (a CI job passes its PR branch, which gives the session a local run on that branch has). Without it, nothing is written. Files in a records directory inside the repository are not chosen as source; a file named with `--files` is checked as named.
- **`rulecast stats --from <dir>`** merges those records with the local log, each counted once; segments in the directory's subdirectories are read too, so a CI artifact download needs no copying, and a copied cache (`findings.jsonl`, `findings.1.jsonl`) is read in the directory itself, so a copy is one project's cache folder. `stats` leads with corrections per agent turn (corrections made in the agent sessions the evidence holds, so numerator and denominator are one sample), the effective false-positive rate (and the delivering rules over the noise budget) and the graduation rate, and shows each rule's effective false-positive rate. A `rulecast run`'s session is no agent session in `sessions`, the weekly counts or recurring files.
- **`rulecast audit`** tells a conventions section only a candidate covers (`coverage.sections[].state: "candidate"`) from one a delivering rule covers: a warning that fails only under `--strict`, and review proposes the candidate's promotion, not a repair.
- `rulecast doctor` reports a candidate as "candidate: backtest only, delivers nothing"; `list` and `validate` show candidates.
- A new guide, The harness loop (`guides/harness-loop.md`); the Git hooks and CI guide adds the `--records` step and the artifact upload.

Breaking changes:

- `.rulecast/.gitignore` now lets through `review.jsonl` and `.gitattributes` besides `baseline.json`. The two texts earlier versions wrote are migrated; an edited one is left alone.
- The first `rulecast review --adopt`, `--decline`, `--record-correction` or `--done` writes `.rulecast/.gitattributes` (`review.jsonl merge=union`) beside the review log. Commit it with the log.
- Every findings record gains `p` (the project's root relative to the repository top), and records gain the event `ev: "run"`.
- `Severity` (exported) gains `"candidate"`, and so `rulecast replay --format json`'s `rules[].severity` can be `"candidate"`.
- `Adapter.listSessions` is a new required field of the adapter port: a custom adapter sets it, or `null` when its agent keeps no readable transcript. The exported adapter contract checks it.
- `UsageError` moved to `core/errors.ts`; `commands/usage.ts` is removed.
- `rulecast stats --format json` rounds every rate to four decimals (was two for a rule's `repeatRate`, `suppressionRate` and `effectiveFalsePositiveRate`); `noisy` compares the exact share.
