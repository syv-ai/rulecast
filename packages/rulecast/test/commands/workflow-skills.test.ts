import { existsSync } from "node:fs"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { describe, expect, test } from "vitest"

import { codexAdapter } from "../../src/adapters/codex/adapter"
import { installHooks } from "../../src/commands/install"
import type { Adapter } from "../../src/core/types"
import { planInit } from "../../src/init/plan"
import { runCli } from "../helpers/cli"
import { createFixture } from "../helpers/fixture"

const setup = ".agents/skills/rulecast-setup/SKILL.md"
const addRule = ".agents/skills/rulecast-add-rule/SKILL.md"
const review = ".agents/skills/rulecast-review/SKILL.md"
const manifest = ".codex/rulecast-owned-files.json"
const read = (root: string, file: string) => readFile(path.join(root, file), "utf8")
const install = (root: string) => runCli(root, ["install", "--agent", "codex"])
const uninstall = (root: string) => runCli(root, ["uninstall", "--agent", "codex"])

async function put(root: string, file: string, content: string): Promise<void> {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true })
  await writeFile(path.join(root, file), content)
}

describe("Codex native workflow distribution", () => {
  test("installs usable native workflows, changes nothing on repeat, and removes only owned skills", async () => {
    const root = await createFixture()
    await put(root, ".agents/skills/personal/SKILL.md", "personal workflow\n")
    await put(root, ".agents/skills/rulecast-setup/notes.txt", "user notes\n")
    expect((await install(root)).code).toBe(0)
    const setupText = await read(root, setup)
    const ruleText = await read(root, addRule)
    expect(setupText).toContain("$rulecast-setup")
    expect(setupText).toContain("nothing is written until they approve")
    expect(ruleText).toContain("$rulecast-add-rule")
    expect(ruleText).toContain("$rulecast-setup")
    expect(ruleText).toContain("rulecast list --catalog")
    expect(ruleText).toContain("Draft, measure and confirm")
    expect(ruleText).toContain("Offer once per convention per session")
    expect(ruleText).toContain("Never commit")
    expect(ruleText).not.toContain("$ARGUMENTS")
    expect(ruleText).not.toContain("/rulecast:")
    const reviewText = await read(root, review)
    expect(reviewText).toContain("name: rulecast-review")
    expect(reviewText).toContain("supplied after $rulecast-review")
    expect(reviewText).toContain("$rulecast-add-rule")
    expect(reviewText).toContain("rulecast review --done")
    expect(reviewText).not.toContain("$ARGUMENTS")
    expect(reviewText).not.toContain("/rulecast:")
    for (const text of [setupText, ruleText]) {
      const policy = text.replace(/\s+/g, " ")
      expect(policy).toMatch(/Codex judging provider is unavailable/i)
      expect(policy).toMatch(/overrides.*select the current harness as judge/i)
      expect(policy).toMatch(/Do not pass unsupported --llm-provider flags or invent authentication/i)
      expect(policy).toMatch(
        /Omit LLM configuration unless the user explicitly approves a supported alternate existing provider/i,
      )
      for (const provider of ["claude-code", "opencode", "anthropic", "openai-compatible"]) {
        expect(policy).toContain(provider)
      }
      expect(policy).toMatch(/only its already-configured authentication/i)
      expect(policy).toMatch(/deterministic rules available without LLM configuration/i)
      expect(policy).toMatch(/nothing is written until the user approves/i)
    }
    for (const provider of ["claude-code", "opencode", "anthropic", "openai-compatible"]) {
      const candidate = await createFixture()
      const preview = await runCli(candidate, [
        "init",
        "--agent",
        "codex",
        "--llm-provider",
        provider,
        "--llm-model",
        "chosen-model",
        "--dry-run",
      ])
      expect(preview.code, preview.stderr).toBe(0)
    }
    const before = await read(root, manifest)
    const repeat = await install(root)
    expect(repeat.code).toBe(0)
    expect(repeat.stdout).not.toContain("wrote ")
    expect(await read(root, manifest)).toBe(before)
    expect((await uninstall(root)).code).toBe(0)
    expect(existsSync(path.join(root, setup))).toBe(false)
    expect(existsSync(path.join(root, addRule))).toBe(false)
    expect(existsSync(path.join(root, manifest))).toBe(false)
    expect(await read(root, ".agents/skills/personal/SKILL.md")).toBe("personal workflow\n")
    expect(await read(root, ".agents/skills/rulecast-setup/notes.txt")).toBe("user notes\n")
  })

  test("upgrades older owned generated text without trusting a marker", async () => {
    const root = await createFixture()
    const older: Adapter = {
      ...codexAdapter,
      install: {
        ...codexAdapter.install!,
        files: codexAdapter.install!.files.map((file) =>
          file.protected ? { ...file, content: `${file.content}\nOlder workflow release\n` } : file,
        ),
      },
    }
    await installHooks(root, older, "shared", 60_000)
    expect((await install(root)).code).toBe(0)
    expect(await read(root, setup)).not.toContain("Older workflow release")
    expect(await read(root, addRule)).not.toContain("Older workflow release")
    expect((await install(root)).stdout).not.toContain("wrote ")
    expect((await uninstall(root)).code).toBe(0)
    expect(existsSync(path.join(root, setup))).toBe(false)
  })

  test("foreign skills block all selected agents before any writes", async () => {
    const root = await createFixture()
    await put(root, setup, "foreign skill\n")
    const result = await runCli(root, ["install", "--agent", "claude-code", "--agent", "codex"])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain(setup)
    expect(result.stderr).toContain("back up and move")
    expect(await read(root, setup)).toBe("foreign skill\n")
    expect(existsSync(path.join(root, ".claude/settings.json"))).toBe(false)
    expect(existsSync(path.join(root, ".codex/hooks.json"))).toBe(false)
    expect(existsSync(path.join(root, addRule))).toBe(false)
    expect(existsSync(path.join(root, manifest))).toBe(false)
  })

  test("an edited owned skill blocks install and doctor advises preserving it; uninstall keeps the edit", async () => {
    const root = await createFixture()
    await install(root)
    const edited = `${await read(root, addRule)}\nMy local workflow policy\n`
    await put(root, addRule, edited)
    const settings = await read(root, ".codex/hooks.json")
    expect((await install(root)).code).toBe(2)
    expect(await read(root, ".codex/hooks.json")).toBe(settings)
    const doctor = await runCli(root, ["doctor"])
    expect(doctor.stdout).toContain(addRule)
    expect(doctor.stdout).toContain("foreign or edited")
    expect((await uninstall(root)).code).toBe(0)
    expect(await read(root, addRule)).toBe(edited)
    expect(existsSync(path.join(root, setup))).toBe(false)
    expect(existsSync(path.join(root, manifest))).toBe(true)
    expect((await install(root)).code).toBe(2)
  })

  test("generated-looking skills without an ownership record are never adopted or deleted", async () => {
    const root = await createFixture()
    await install(root)
    const before = await read(root, setup)
    await rm(path.join(root, manifest))
    const result = await install(root)
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("protected file collision")
    expect(await read(root, setup)).toBe(before)
    expect((await uninstall(root)).code).toBe(0)
    expect(await read(root, setup)).toBe(before)
    expect(existsSync(path.join(root, addRule))).toBe(true)
  })

  test("missing optional workflows are repairable without claiming hooks fail", async () => {
    const root = await createFixture()
    await install(root)
    await rm(path.join(root, setup))
    const doctor = await runCli(root, ["doctor"])
    expect(doctor.stdout).toContain(`${setup} is missing`)
    expect(doctor.stdout).not.toContain("every hook fails")
    expect((await install(root)).code).toBe(0)
    expect(await read(root, setup)).toContain("$rulecast-setup")
  })

  test("surviving foreign settings references retain skills and their ownership for later removal", async () => {
    const root = await createFixture()
    await install(root)
    const settings = JSON.parse(await read(root, ".codex/hooks.json"))
    settings.foreign = { command: `cat ${setup}` }
    await put(root, ".codex/hooks.json", `${JSON.stringify(settings)}\n`)
    expect((await uninstall(root)).code).toBe(0)
    expect(await read(root, setup)).toContain("$rulecast-setup")
    expect(existsSync(path.join(root, manifest))).toBe(true)
    expect(JSON.parse(await read(root, ".codex/hooks.json"))).toEqual({ foreign: { command: `cat ${setup}` } })
    await put(root, ".codex/hooks.json", "{}\n")
    expect((await uninstall(root)).code).toBe(0)
    expect(existsSync(path.join(root, setup))).toBe(false)
  })

  test("init plans complete skill installation and refuses collisions before returning config writes", async () => {
    const selections = {
      agents: [{ adapter: codexAdapter, scope: "shared" as const }],
      hooks: [],
      catalog: null,
      settings: {},
    }
    const context = { configText: null, verifyMs: 60_000, dir: "/project", guard: false, readText: async () => null }
    const changes = await planInit(selections, context)
    expect(changes.some((change) => change.file === setup && change.commit)).toBe(true)
    expect(changes.some((change) => change.file === addRule && change.commit)).toBe(true)
    expect(changes.some((change) => change.file === manifest && change.commit)).toBe(true)
    await expect(
      planInit(selections, { ...context, readText: async (file: string) => (file === setup ? "foreign" : null) }),
    ).rejects.toThrow("protected file collision")
  })
})
