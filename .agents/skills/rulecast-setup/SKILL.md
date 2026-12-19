---
name: rulecast-setup
description: "Sets rulecast up in a project with the developer: reads what the repository can tell, shows one page of defaults with the few questions only the developer can answer, and writes it once they approve. Use when the developer asks to set up, install, configure or start using rulecast, or when $rulecast-add-rule finds no rulecast config."
---

## Codex judging provider

The Codex judging provider is unavailable. This overrides any setup guide advice
to select the current harness as judge. Do not pass unsupported --llm-provider
flags or invent authentication. Omit LLM configuration unless the user explicitly
approves a supported alternate existing provider: claude-code, opencode, anthropic
or openai-compatible. Use only its already-configured authentication.
Keep deterministic rules available without LLM configuration and preserve the
preview-and-approval workflow: nothing is written until the user approves.


# Set up rulecast

The developer asked to set rulecast up. Use any request supplied after $rulecast-setup as their setup preferences.

Setting rulecast up is a conversation with the developer: they decide every choice, and nothing is written until they approve. If they are not here, stop and say so.

Read [SETUP.md](https://raw.githubusercontent.com/syv-ai/rulecast/v0.23.0/agents/SETUP.md) and follow it. What the developer said above answers some of its questions or strikes some defaults: say how you read it.
