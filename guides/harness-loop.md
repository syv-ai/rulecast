# The harness loop

Every time you correct your agent, a rule could have caught the mistake and didn't. The rules, docs and hooks around the agent are its harness. `/rulecast:review` looks at what happened since the last review and proposes changes to the harness. You decide each one.

rulecast works at three speeds:

1. **Turn.** An edit breaks a rule, and the agent gets the finding and the doc section in the same turn.
2. **Change.** The stop check, pre-commit and CI hold a change until it is clean.
3. **Harness.** You run a review now and then. A noisy rule gets quieter, a rule that works starts to block, and a correction you keep making becomes a rule.

The first two run on their own. The third runs only when you start it.

## A review

In Claude Code:

```text
/rulecast:review
```

In Codex it is `$rulecast-review`, and in Pi `/skill:rulecast-review`, once `rulecast install` has set the agent up. The agent runs `rulecast review --format json`, reads your recent agent conversations for corrections, and asks you about each proposal in turn: adopt, skip or decline. Adopting does not edit the config by itself: the agent shows you the edit, and writes it when you approve. At the end it shows you the diff to commit.

The cycle is Plan-Do-Check-Act (PDCA):

- **Check.** Collect what happened: findings from agent hooks, CI and cloud runs, and your corrections.
- **Plan.** Turn it into proposals.
- **Do.** You decide each one.
- **Act.** `rulecast stats` shows whether the harness got stronger, and the next review shows whether each change you adopted had the effect it was meant to.

## What review proposes

`rulecast review` computes these proposals from the numbers. No model is involved, so the same evidence always gives the same proposals.

- **Repair.** A rule whose examples fail or are missing, a rule that does not compile, a section of your conventions doc that no rule covers, or a conventions doc that does not exist. A section only a candidate covers is not a repair: promoting the candidate is. A rule whose examples don't prove it might flag everything, or nothing.
- **Demote.** More than 10% of a rule's findings were left in place or silenced, over at least 5 findings. That is over its noise budget (Google's Tricorder used 10%), and agents learn to ignore a noisy rule. An `error` becomes a `warning`, a `warning` is switched off. A rule up for demotion gets no other proposal in the same review.
- **Promote.** A `warning` whose findings get fixed (80% or more, over at least 10), almost never left or silenced (2% or less), with no existing instance in the project, can block as an `error`. One that meets the rest but has existing instances, or whose instances rulecast cannot count (an `llm` rule, say), is listed under "blocked" with what blocks it, for information: it is proposed once nothing does. A `candidate` rule becomes a `warning` once `rulecast audit` proves it on its examples.
- **Graduate.** A rule moves to a stronger kind of check. An `llm` rule whose findings get fixed could be a free, mechanical check. A detector rule that keeps firing in five or more sessions points to an API or type change that would make the mistake impossible. A correction of something a rule already covers means the rule's check did not hold.

The skill adds **new lessons**: conventions no rule covers yet. It looks for them in three places in this workspace:

- **Agent transcripts.** Only your own words count: what you typed, your answers to the agent's questions, and your feedback when you rejected a tool call. Each comes with the few things the agent did just before it. `rulecast review --sources` prints this condensed view, so the skill never reads tool output, subagent reports or other sessions' messages, which make up nearly all of a transcript.
- **Agent memories.** The notes your agent keeps between sessions, such as Claude Code's `memory/` files.
- **Docs.** Where conventions usually live: `AGENTS.md` or `CLAUDE.md`, the contributing guide, the README at each config's root, and decision records. List any other docs in the config's `review_docs`. Your conventions doc is left out, because review's repair proposals already cover it. So is any section a rule cites.

A lesson needs support. Either a doc states it, or it comes up in at least two sessions, where a memory counts as one. A remark in one conversation is not yet a convention. Adopted lessons are written into your conventions doc, and their rules are drafted together, as in the [conventions interview](../agents/CONVENTIONS.md). `/rulecast:add-rule` is for the other case, when you catch an agent doing something wrong in the moment. When a review finds more than 10 new lessons, as a first review of a project with few rules can, the skill puts them on a review page instead of asking about each in the chat. Each review reads only what is new: transcripts past the line the last review reached, and memories and doc sections whose text has changed.

A declined proposal is not proposed again. A skipped one can come back.

## Candidates

A new rule can start as `severity: candidate`. It delivers nothing: no agent sees it, and nothing fails on it. `rulecast test <id> --history` shows what it would have reported on recent commits. Once `rulecast audit` proves it on its examples, review proposes making it a `warning`, and later an `error`. Each step is a one-word change in the config.

## Records from anywhere

Agent hooks record their findings on your machine. A CI job or a cloud agent has its own machine, so `rulecast run --records <dir>` writes its findings to a directory you keep as an artifact. Each run writes one new file, named after a hash of its content. A file is never changed, and collecting the same file twice counts it once.

Point a review at the files you collected:

```sh
rulecast review --from ci-records
```

Local runs, CI runs and cloud runs all write the same records, so a mix of them works. [Records for review](git-hooks-ci.md#records-for-review) has the CI step.

Runs of one session are compared in order. A finding that a later run no longer reports was fixed. A CI job usually checks out a single commit, not a branch, so pass the PR's branch as the session: `--records-session "$GITHUB_HEAD_REF"`. rulecast stores it as `run:<branch>`, the session a local `rulecast run --records` on the same branch uses, so a finding CI reported and you fixed locally reads as fixed.

## The review log

What a review covered is kept in `.rulecast/review.jsonl`: one line per event, appended, never rewritten. Commit it with the review's changes. A teammate's next review then starts where yours ended. The effect of each adopted change is measured on the evidence that review reads, from the day it was adopted: what the change should move, such as the stops a demoted `error` blocked or the corrections in the agent sessions recorded since. Whether a change held compares what one review reads with what a later one reads, so both must read the same records (the same `--from`) for the comparison to mean anything, for example when different people run the reviews.

Each review appends a line that lists everything it covered, about 30 bytes for each CI run. At 10,000 CI runs a month that is about 300 KB a month.

Two branches that each ran a review both append to the file. `.rulecast/.gitattributes`, written with the log on the first review, tells git to merge it by keeping both sides' lines (`merge=union`). Commit it too. The order of the lines does not matter to rulecast. A hosting service that merges on its own servers may not use that setting and may report a conflict. Merge the branch locally instead, where git applies it, and push.

## The numbers

`rulecast stats` leads with three numbers:

- **Corrections per agent turn.** How often you had to correct the agent, counted over the agent sessions the evidence holds: on your machine, your sessions; with `--from` and the team's records, the team's. It should go down.
- **Effective false positives.** The share of findings that were left in place or silenced, and how many rules are over the noise budget.
- **Graduation rate.** Of the corrections a review turned into a rule or declined, the share that became a mechanical check: a detector, a check you already run, or an API change.

The fields are in the [stats reference](../agents/reference/stats.md).
