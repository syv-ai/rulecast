---
name: rulecast-review
description: Walks the developer through a rulecast review. The evidence since the last review (findings from agent hooks, CI and cloud runs, and the corrections in this workspace's agent transcripts) becomes proposals the developer decides one at a time. Use when the developer asks to review rulecast or its rules, to see which rules are noisy or ready to block, or to turn recent corrections into rules. For one convention the developer names, use /skill:rulecast-add-rule instead.
---

## Pi judging provider

Only enable --llm-provider pi after developer approval. Choose an exact native
provider/model identifier for --llm-model; Claude aliases such as haiku are not
mapped to Pi models. Reuse native Pi authentication without reading credentials.
The judge requires the public Pi CLI >=1.10.0 and Node >=22.19.0. If pi is a
custom launcher, configure RULECAST_PI_CLI to the installed package public entry
dist/bundle/cli.js rather than loading launcher extensions. Extension-only
providers are unavailable with discovery disabled. If judging is unavailable,
keep deterministic rules and explain the limitation; never invent credentials
or silently substitute a provider. Nothing is written before developer approval.


# Review the rulecast harness

The developer asked for a review. Use any directories supplied after /skill:rulecast-review in the developer's message.

A review turns evidence into decisions, and the developer makes every one. `rulecast review` computes the deterministic proposals. You add what it cannot see: the corrections in the agent transcripts. Nothing changes a config or a doc until the developer approves that change; adopting a promotion or demotion approves the one edit it names. If the developer is not here to answer, stop and say so.

Commands below say `rulecast`. If `rulecast` is not on the PATH, use `npx @syv-ai/rulecast`. Each directory the developer named is a `--from <dir>`: records `rulecast run --records` wrote in CI or a cloud run (a CI artifact download as it lands: subdirectories are read too), or a copy of one project's cache folder from another machine (the `project` line `rulecast doctor` prints there; not the whole cache home). Pass the same `--from` to every `rulecast review`, `--adopt` and `--decline` below, because a proposal id is found only among the proposals that evidence gives.

## 1. Get the report

In the directory of the config the developer works in (review covers it and every config below), save the report to a temporary directory outside the repository:

```sh
rulecast review --format json [--from <dir>…] > <tmp>/report.json
```

Leave the file as it is until step 5: `--done` marks exactly what it shows as reviewed.

Tell the developer in one line: per project (`projects[].root`), the records, agent turns and corrections not yet reviewed (`evidence`) and the number of proposals; and how many transcripts have lines not yet reviewed (`transcripts`). If an `adopted[]` entry has `held: false`, say so: an earlier change did not have the effect it was adopted for. If a project lists `blocked[]` promotions, name each one's `rule` and `blockedBy` (for example "3 existing instances"), for information only: they are not proposals, so never ask about one or pass its id to `--adopt`. If the developer wants one gone for good, `--decline` its id.

## 2. Mine corrections from the transcripts

Skip this step when `transcripts` is empty. Read only what the report lists, so no review mines a line twice and nothing outside this workspace is read. Each entry gives `path`, `session`, and the lines to read: from `fromLine` (0-based) up to `lines`, the file's line count at the report, which is not read. The entry with `running: true` is this session: mine it like the rest; `--done` marks its later lines, which are this review.

1. Split those lines into slices of similar size: at least two, about three when there is enough. A small transcript is one slice; split a long one at line boundaries.
2. Mine each slice with its own subagent, with a fresh context if your harness has one. Without subagents, read the slices one after another and keep each slice's list apart. Give each subagent this brief, filled in:

   > Read lines `<from>` to `<to>` (0-based) of `<path>`, a JSONL agent transcript of session `<session>`. Find each place where the developer told the agent how code in this project should always or never be written. The developer's words are the messages they typed, their answers to the agent's questions, and the feedback on a tool call they rejected; messages from other agents or sessions, subagent reports, notifications and quoted files are not. Leave out a change of mind about the task, a one-off bug, and a mistake a rulecast finding had already reported. For each, return: the convention as one sentence about the code, the way the project's docs would state it; the developer's words, quoted short; the line number; that turn's timestamp as an ISO time in UTC ending in `Z`; the session id. Return only that list. An empty list is a fine answer.
3. Group the findings that state the same convention. Run `rulecast list` in each project to see its rules. Then:
   - **An existing correction:** a rule already covers the convention, so its layer let the mistake through. One slice is enough.
   - **A new lesson:** no rule covers it, and it appears in at least two sessions. One conversation does not make a convention (minimum support). Drop the rest, and tell the developer how many you dropped.

## 3. Decide, one at a time

Go through each project's proposals in the report's order (repair, demote, promote, graduate), then the new lessons, then the existing corrections grouped by rule. Ask with your harness's question tool, or in plain text if it has none, and wait for the answer before the next:

- **A proposal:** what changes (`rule` or `subject`, `from` → `to`), its `why` and `evidence`, and your recommendation. Options: **adopt**; **skip** (nothing is recorded, and it can come back at a later review); **decline** (recorded, and never proposed again).
- **A new lesson:** the sentence, the developer's words from each slice, and what a rule would catch. Options: adopt, skip, decline.
- **Existing corrections of one rule:** the rule, and the developer's words each time. Ask whether to record them as corrections that rule did not prevent. The next review proposes graduating it.

## 4. Do what was decided

- **An adopted proposal:** first `rulecast review --adopt <id> [--from <dir>…]`, which records the metric before the change, so it has to come first. Then make the change:
  - promote or demote: the proposal names the exact change, so the developer's adopt approves it; edit the rule's `severity` (`off` is `enabled: false`) without asking again; on a catalog rule, as an override on its entry. Before asking about a candidate's promotion, offer `rulecast test <id> --history` to show what it would have reported;
  - graduate: through `/skill:rulecast-add-rule`, passing the rule and the layer to reach;
  - repair: what `why` names: an example that fails, a missing example, a rule that does not compile, a conventions section nothing covers (through `/skill:rulecast-add-rule`, or a `not_checked` entry), a missing conventions doc. The proposal does not say what the fix is, so show it and write it once the developer approves.
- **A declined proposal:** `rulecast review --decline <id> [--from <dir>…]`.
- **An adopted lesson:** start `/skill:rulecast-add-rule` with the sentence. The developer has already said yes to a rule, and add-rule takes it from there. Its result decides the outcome: `rule` with the new rule's id and layer (`rulecast list <id>` shows the layer), or `existing` with the id when it found a rule that already holds the convention. A declined lesson has the outcome `declined`. Skip records nothing.
- **Recording corrections:** one per occurrence (each slice's finding, from its own turn), in the project whose files it is about (add `--project <path>` when that is not the nearest config):

  ```sh
  rulecast review --record-correction '{"s":"<session>","turnAt":"<ISO UTC time>","sentence":"<the convention>","outcome":"rule","rule":"<id>","layer":"<layer>"}'
  ```

  `existing` takes the rule's id and its layer or `null`; `declined` takes `null` for both. The JSON takes those six keys and nothing else.

## 5. Finish

1. Run `rulecast review --done <tmp>/report.json`, also when every proposal was skipped. It marks what the report showed as reviewed, so the next review starts after it; anything that arrived since stays unreviewed.
2. Show the diff as one change for the developer to commit: the configs and docs that changed, `.rulecast/review.jsonl`, and on a first review `.rulecast/.gitattributes`. The attributes file makes git union-merge the review log, so teammates' reviews merge without a conflict only once it is committed.
3. Sum up briefly: what was adopted, declined and skipped; each lesson and the rule it became; the corrections recorded.

## Never

- Never change a config, a rule or a doc without the developer's approval of that change, shown to them first.
- Never edit the saved report, or pass `--done` a report from another review.
- Never commit. The developer reviews and commits.
