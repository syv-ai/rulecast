---
name: rulecast-setup
description: "Sets rulecast up in a project with the developer: reads what the repository can tell, shows one page of defaults with the few questions only the developer can answer, and writes it once they approve. Use when the developer asks to set up, install, configure or start using rulecast, or when /skill:rulecast-add-rule finds no rulecast config."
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


# Set up rulecast

The developer asked to set rulecast up. Use any request supplied after /skill:rulecast-setup as their setup preferences.

Setting rulecast up is a conversation with the developer: they decide every choice, and nothing is written until they approve. If they are not here, stop and say so.

Read [SETUP.md](https://raw.githubusercontent.com/syv-ai/rulecast/v0.21.0/agents/SETUP.md) and follow it. What the developer said above answers some of its questions or strikes some defaults: say how you read it.
