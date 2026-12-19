---
name: rulecast-add-rule
description: "Turns one convention into a rulecast rule, with the developer approving every change. The convention is the one the developer names, or, with nothing named, the one the session just showed. Use when the developer asks to add a rulecast rule, to make rulecast catch something, or to stop a mistake from recurring. Also when, in a rulecast project with the developer there to answer, they correct you and the correction says how code here should always or never be written. Then do not start this skill. Finish the fix and end that reply with one line: Want me to add a rulecast rule for this? \"<the convention, in one sentence about the code>\". Offer once per convention per session, never again for that convention after a no, and at most once per reply. Do not offer for a change of mind about this task, a one-off bug, or a mistake a rulecast finding already caught. Start this skill only after a yes, passing that sentence."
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


# Add a rulecast rule

Turn one convention into a rulecast rule. The developer decides what the convention is, where it is written down, and whether the rule stays. Ask at each step below, and wait for the answer.

Use the convention supplied after /skill:rulecast-add-rule in the developer's message. With no convention supplied, use what this session showed, as described below.

Commands below say `rulecast`. If `rulecast` is not on the PATH, use `npx @syv-ai/rulecast`.

## If you were not asked

- **The developer said yes to your offer of a rule.** They asked for the convention as you worded it. Take it as confirmed in step 1, unless they reworded it, and go on to step 2. Do not ask again whether they want a rule.
- **You started this yourself, without offering first.** Say so before anything else: name the correction that made you think a rule would help, and ask whether they want one. Stop if they don't.
- **You were told to work without the developer.** Stop and say why: only the developer can choose a convention.

## 1. Name the convention

Never start drafting until the developer has confirmed which rule to add. Always ask with a recommendation.

- **If the developer named one above,** recommend a wording of it.
- **If they named nothing,** look back over this session for what should not happen again: a correction the developer made, an edit they asked you to undo, a review comment, a mistake you or they caught. If the session shows nothing clear, look briefly in your memory of this project, if you keep one, for corrections the developer made before.
  - **One candidate:** recommend it.
  - **Several:** list them, recommend the one you would add first and say why (the most recent, the one most likely to recur, the one code shows most clearly), and ask which.

Write each candidate as one sentence about the code, the way the project's docs would state it: "Services raise domain exceptions, never `HTTPException`", not "don't do what I did in `users.py`". For the one you recommend, add a line on what the rule would catch and where. Then ask the developer to confirm or correct it, and wait.

A convention says what should hold from now on. If what happened was a one-off bug, say so and recommend a test instead of a rule; add a rule only if the developer still wants one.

## 2. Check that rulecast is set up, and find the config

1. Find the `.rulecast-config.yaml` files above the files the convention is about. A repository can have one at the top, one per package, or both, and every config above a file applies to it. If there is none, stop: rulecast is not set up yet. Offer `/skill:rulecast-setup`, which follows [SETUP.md](https://raw.githubusercontent.com/syv-ai/rulecast/v0.21.0/agents/SETUP.md) with the developer.
2. Choose the config with the developer. A convention about one package goes in that package's config; one for the whole repository goes in the top config.
3. In that config's directory, run `rulecast list`. If a rule already enforces the convention and should have caught what happened, the work is to fix that rule rather than add one. Show the developer what it checks and why it missed, and continue from "4. Draft, measure and confirm the rule" below with that rule. If the `not_checked` entries it prints at the end name the convention's section, the convention was considered before: tell the developer the reason given then, and ask whether it still holds.
4. Run `rulecast list --catalog`. If a catalog rule enforces the convention, recommend adopting it over drafting a new one: show what it checks and how many of the project's files it matches (`rulecast list --catalog <id>`), and with the developer's agreement run `rulecast add <id>` in that config's directory. Then find its section as "3. Find where the convention is written" below says, add it as a `context` override on the entry, and go to "5. Finish".

## 3. Find where the convention is written

Every rule cites the doc section that states its convention, so the agent that breaks it reads why.

- Look in the project's docs (`AGENTS.md`, `CLAUDE.md` and the docs they point to) for a section that states the convention. A section about the same area is not enough: it has to state this rule.
- If no section does, propose one: the sentence from step 1, and a line on why if the developer gave a reason. It goes where the first line of `rulecast list` says new conventions go. If that is a folder, propose the file: the existing area it belongs to, or a new one. If nothing is set, propose a place next to related conventions. The developer can name another place and has the final say. Show it, and write it only after the developer agrees to the wording and the place.

## 4. Draft, measure and confirm the rule

Follow [DRAFT-RULES.md](https://raw.githubusercontent.com/syv-ai/rulecast/v0.21.0/agents/DRAFT-RULES.md) for this one convention: section 2 to tell whether code can show a break and to pick the detector, then section 3, steps 1 to 7. Draft in the config chosen in step 2, and run its commands in that config's directory.

- **Climb the ladder first** (DRAFT-RULES.md section 2): recommend the highest layer that holds the convention, and say why each higher one does not.
  1. **Structure:** an API or type change that makes the mistake impossible. Propose it; on a yes, write an `enforced_by: structure` rule, plus a pattern rule that locks out the old form until it is gone.
  2. **External:** a check the project already runs catches it. Write an `enforced_by: external` rule whose `run` is that check exactly as the project runs it, with `output` and `rules` pinning it to the one lint rule when the tool reports rule ids.
  3. **Detector**, then **judgment** (`llm`, only as DRAFT-RULES.md allows), then **guidance** (a touch rule).

  Record the choice in the rule's `provenance`: `correction` is the sentence from step 1, and `not_higher` says why no higher layer holds it.
- Every rule except a structure or touch rule needs at least one `bad` and one `good` example, and `rulecast test <id>` must pass: the examples are the proof that its enforcer catches the break and leaves the fix alone.
- If code cannot show a break, there is no pattern rule. Offer a touch rule that delivers the section, as DRAFT-RULES.md does for guidance. If the developer does not want one, propose a `not_checked` entry in the config instead, with the section and the reason, as DRAFT-RULES.md section 4 describes. Write nothing about it in the docs.
- When the convention came from this session, the code that broke it is the best `bad` example, and the fix is a good `good` one. Shorten both to the lines that matter.

## 5. Finish

If the approved rule has `refuse_write` (adopted with `rulecast add` or written into the config), run `rulecast install` where sessions start, so the hook that refuses writes is registered. `rulecast add` says so when it is missing.

Tell the developer, briefly:

- the convention, and the doc section it now cites;
- the rule's id, its layer and what enforces it, with the `--against` (or `--history`) counts where they apply;
- what `rulecast audit` now says about it, and any convention section it lists as not covered;
- anything you proposed and they turned down.

## Never

- Never change `.rulecast-config.yaml`, a rule or a doc without the developer's approval of that change, shown to them first. This holds whoever started the skill.
- Never weaken another rule, or add a `rulecast-ignore`, to make the new one pass.
- Never commit. The developer reviews and commits.
