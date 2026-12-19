---
name: rulecast-review
description: Walks the developer through a rulecast review. The evidence since the last review (findings from agent hooks, CI and cloud runs, and the conventions in this workspace's agent transcripts, memories and docs) becomes proposals the developer decides one at a time. Use when the developer asks to review rulecast or its rules, to see which rules are noisy or ready to block, or to turn recent corrections into rules. For one convention the developer names, use /skill:rulecast-add-rule instead.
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

A review turns evidence into decisions, and the developer makes every one. `rulecast review` computes the deterministic proposals. You add what it cannot see: the conventions the developer stated in agent transcripts, agent memories and docs. Nothing changes a config or a doc until the developer approves that change; adopting a promotion or demotion approves the one edit it names. If the developer is not here to answer, stop and say so.

Commands below say `rulecast`. If `rulecast` is not on the PATH, use `npx @syv-ai/rulecast`. Each directory the developer named is a `--from <dir>`: records `rulecast run --records` wrote in CI or a cloud run (a CI artifact download as it lands: subdirectories are read too), or a copy of one project's cache folder from another machine (the `project` line `rulecast doctor` prints there; not the whole cache home). Pass the same `--from` to every `rulecast review`, `--adopt` and `--decline` below, because a proposal id is found only among the proposals that evidence gives.

## 1. Get the report

In the directory of the config the developer works in (review covers it and every config below), save the report to a temporary directory outside the repository:

```sh
rulecast review --format json [--from <dir>…] > <tmp>/report.json
```

Leave the file as it is until step 5: `--done` marks exactly what it shows as reviewed.

Tell the developer in one line: per project (`projects[].root`), the records, agent turns and corrections not yet reviewed (`evidence`) and the number of proposals; and the sources not yet reviewed (`sources`): transcripts with their `developerTurns`, memories and doc sections. If an `adopted[]` entry has `held: false`, say so: an earlier change did not have the effect it was adopted for. If a project lists `blocked[]` promotions, name each one's `rule` and `blockedBy` (for example "3 existing instances"), for information only: they are not proposals, so never ask about one or pass its id to `--adopt`. If the developer wants one gone for good, `--decline` its id.

## 2. Mine the sources

Skip this step when `sources` has no memory or doc and no transcript with `developerTurns` above 0. Mine only what the report lists, through `--sources`, so no review mines anything twice and nothing outside this workspace is read. It prints, for each transcript, the developer's own words, each after the few things the agent did just before it, every entry led by `L<line>`; and each memory and doc section whole, led by its `content:` id. The transcript with `running: true` is this session: mine it like the rest; `--done` marks its later lines, which are this review.

1. Save the projection next to the report: `rulecast review --sources <tmp>/report.json > <tmp>/sources.txt`.
2. Mine on this session's model: mining is judgement, so never hand it to a smaller one. If the sum of the sources' `chars` is at most `sourceBudget`, one miner reads the whole file: a subagent with a fresh context if your harness has one, or you. Otherwise split the sources into batches of whole sources, each under `sourceBudget` (a source over it alone is a batch of its own), print each batch with one `--source <id>` per source in it, and mine each batch with its own subagent; without subagents, read the batches one after another. Give each miner this brief, filled in:

   > Read `<file>`: what this project's agent transcripts, agent memories and docs say, from a rulecast review. A transcript entry is `L<line> developer (<how>, <time>): <words>` or `L<line> agent: <what it did>`; a memory or doc section follows a `== content:<id>` line. Find each convention: how code in this project should always or never be written. In a transcript, only the developer's words count, and the agent entries before them show what they answered. Text the developer pasted or quoted (a file, a log, another project's guide) is not their words, and neither is anything a `developer` entry relays from another agent or a summary. A message cut short ends with the line of the transcript file (named in its `==` header) that holds it whole. A memory is the agent's note of a correction the developer made. A doc section states what the project expects. Leave out a change of mind about the task, a one-off bug, a mistake a rulecast finding had already reported, preferences about how the agent works or talks rather than about the code, and anything the file does not attribute to the developer or the docs. For each, return: the convention as one sentence about the code, the way the project's docs would state it; the words, quoted short; for a transcript, the session id, the `L` line and that entry's time; for a memory or doc section, its `content:` id and whether it is a memory or a doc. Return only that list. An empty list is a fine answer.
3. Group the findings that state the same convention. Run `rulecast list` in each project to see its rules. Then:
   - **An existing correction:** a rule already covers the convention, and a transcript shows the developer correcting it, so its layer let the mistake through. One session is enough. A memory or doc section a rule covers is no correction: drop it.
   - **A new lesson:** no rule covers it, and either a doc section states it, or it has two sources of support among distinct sessions and memories (a memory counts as one session). One conversation does not make a convention (minimum support). Drop the rest, and tell the developer how many you dropped.

## 3. Decide, one at a time

With more than 10 new lessons, as on a first review of a project with few rules, don't ask about them in the chat: put them on the review page, as section 3a of [CONVENTIONS.md](https://raw.githubusercontent.com/syv-ai/rulecast/v0.22.0/agents/CONVENTIONS.md) describes for many candidates, with each lesson's words and sources, and read the developer's decisions back from it. A kept lesson is adopted, a declined one declined, and an undecided one skipped. Ask about the proposals and the existing corrections in the chat as below.

Go through each project's proposals in the report's order (repair, demote, promote, graduate), then the new lessons, then the existing corrections grouped by rule. Ask with your harness's question tool, or in plain text if it has none, and wait for the answer before the next:

- **A proposal:** what changes (`rule` or `subject`, `from` → `to`), its `why` and `evidence`, and your recommendation. Options: **adopt**; **skip** (nothing is recorded, and it can come back at a later review); **decline** (recorded, and never proposed again).
- **A new lesson:** the sentence, the words from each source (the session, memory or doc section they came from), and what a rule would catch. Options: adopt, skip, decline.
- **Existing corrections of one rule:** the rule, and the developer's words each time. Ask whether to record them as corrections that rule did not prevent. The next review proposes graduating it.

## 4. Do what was decided

- **An adopted proposal:** first `rulecast review --adopt <id> [--from <dir>…]`, which records the metric before the change, so it has to come first. Then make the change:
  - promote or demote: the proposal names the exact change, so the developer's adopt approves it; edit the rule's `severity` (`off` is `enabled: false`) without asking again; on a catalog rule, as an override on its entry. Before asking about a candidate's promotion, offer `rulecast test <id> --history` to show what it would have reported;
  - graduate: through `/skill:rulecast-add-rule`, passing the rule and the layer to reach;
  - repair: what `why` names: an example that fails, a missing example, a rule that does not compile, a conventions section nothing covers (through `/skill:rulecast-add-rule`, or a `not_checked` entry), a missing conventions doc. The proposal does not say what the fix is, so show it and write it once the developer approves.
- **A declined proposal:** `rulecast review --decline <id> [--from <dir>…]`.
- **Adopted lessons:** not through `/skill:rulecast-add-rule`, which is for correcting an agent in the moment. Take them together through [CONVENTIONS.md](https://raw.githubusercontent.com/syv-ai/rulecast/v0.22.0/agents/CONVENTIONS.md) from step 4 with the developer: write each into the conventions doc (`rulecast list` says where new conventions go; when none is set, ask, as that step says), then draft their rules with [DRAFT-RULES.md](https://raw.githubusercontent.com/syv-ai/rulecast/v0.22.0/agents/DRAFT-RULES.md) as one batch the developer approves. A lesson decided in the chat is a batch of one. The result decides the outcome of the transcript findings behind each lesson: `rule` with the new rule's id and layer (`rulecast list <id>` shows the layer), or `existing` with the id when a rule already holds the convention. A declined lesson has the outcome `declined`. Skip records nothing. A lesson from memories and docs alone records nothing: `--done` marks its sources.
- **Recording corrections:** one per occurrence (each transcript finding, from its own turn), in the project whose files it is about (add `--project <path>` when that is not the nearest config):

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
