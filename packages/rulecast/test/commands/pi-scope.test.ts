import { existsSync } from "node:fs"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { describe, expect, test } from "vitest"

import { piAdapter } from "../../src/adapters/pi/adapter"
import { installHooks } from "../../src/commands/install"
import type { Adapter } from "../../src/core/types"
import { runCli } from "../helpers/cli"
import { createFixture } from "../helpers/fixture"

const read = (root: string, file: string) => readFile(path.join(root, file), "utf8")
async function put(root: string, file: string, text: string) {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true })
  await writeFile(path.join(root, file), text)
}
const setup = "skills/rulecast-setup/SKILL.md"
const addRule = "skills/rulecast-add-rule/SKILL.md"
const review = "skills/rulecast-review/SKILL.md"

async function fixture() {
  const root = await createFixture()
  const home = await createFixture()
  const agent = path.join(home, "custom-agent")
  const env = { HOME: home, RULECAST_HOME: path.join(home, "cache"), PI_CODING_AGENT_DIR: agent }
  return { root, home, agent, env }
}

describe("Pi user-wide workflows", () => {
  test("uses the command environment, supports coexistence, and removes only the selected installation", async () => {
    const { root, agent, env } = await fixture()
    await put(agent, "settings.json", '{"theme":"dark","extensions":["./foreign.ts"]}')
    const personal = await runCli(root, ["install", "--agent", "pi", "--scope", "personal"], "", env)
    expect(personal.code, personal.stderr).toBe(0)
    expect(personal.stdout).toContain("user-wide")
    expect(JSON.parse(await read(agent, "settings.json"))).toEqual({
      theme: "dark",
      extensions: ["./foreign.ts", "./rulecast.ts"],
    })
    expect(existsSync(path.join(agent, "settings.local.json"))).toBe(false)
    expect(existsSync(path.join(root, ".pi"))).toBe(false)
    const setupText = await read(agent, setup)
    const ruleText = await read(agent, addRule)
    expect(setupText).toContain("/skill:rulecast-setup")
    expect(setupText).toContain("nothing is written until they approve")
    expect(ruleText).toContain("/skill:rulecast-add-rule")
    expect(ruleText).toContain("rulecast list --catalog")
    expect(ruleText).toContain("Draft, measure and confirm")
    expect(ruleText).toContain("Offer once per convention per session")
    expect(ruleText).toContain("Never commit")
    expect(ruleText).not.toContain("$ARGUMENTS")
    const reviewText = await read(agent, review)
    expect(reviewText).toContain("supplied after /skill:rulecast-review")
    expect(reviewText).toContain("/skill:rulecast-add-rule")
    expect(reviewText).not.toContain("$ARGUMENTS")
    expect(ruleText).not.toContain("Codex judging provider")
    expect((await runCli(root, ["install", "--agent", "pi", "--scope", "personal"], "", env)).stdout).not.toContain(
      "wrote ",
    )
    await rm(path.join(agent, setup))
    const doctor = await runCli(root, ["doctor"], "", env)
    expect(doctor.stdout).toContain(path.relative(root, path.join(agent, "settings.json")))
    expect(doctor.stdout).not.toContain("Pi — not installed")
    expect(doctor.stdout).toContain("rulecast install --agent pi --scope personal here")
    expect((await runCli(root, ["install", "--agent", "pi", "--scope", "personal"], "", env)).code).toBe(0)
    expect((await runCli(root, ["install", "--agent", "pi"], "", env)).code).toBe(0)
    expect((await runCli(root, ["uninstall", "--agent", "pi", "--scope", "personal"], "", env)).code).toBe(0)
    expect(existsSync(path.join(agent, setup))).toBe(false)
    expect(JSON.parse(await read(agent, "settings.json"))).toEqual({ theme: "dark", extensions: ["./foreign.ts"] })
    expect(await read(root, `.pi/${setup}`)).toBe(setupText)
  })

  test("expands a native tilde agent directory consistently for install, doctor and uninstall", async () => {
    const { root, home, agent, env } = await fixture()
    const nativeEnv = { ...env, PI_CODING_AGENT_DIR: "~/custom-agent" }
    await put(agent, "settings.json", '{"extensions":["./foreign.ts"]}')
    const installed = await runCli(root, ["install", "--agent", "pi", "--scope", "personal"], "", nativeEnv)
    expect(installed.code, installed.stderr).toBe(0)
    expect(await read(agent, setup)).toContain("/skill:rulecast-setup")
    expect(existsSync(path.join(root, "~"))).toBe(false)
    await rm(path.join(agent, setup))
    const doctor = await runCli(root, ["doctor"], "", nativeEnv)
    expect(doctor.stdout).toContain(path.relative(root, path.join(home, "custom-agent/settings.json")))
    expect(doctor.stdout).toContain("rulecast install --agent pi --scope personal here")
    expect((await runCli(root, ["uninstall", "--agent", "pi", "--scope", "personal"], "", nativeEnv)).code).toBe(0)
    expect(JSON.parse(await read(agent, "settings.json"))).toEqual({ extensions: ["./foreign.ts"] })
    expect(existsSync(path.join(agent, addRule))).toBe(false)
  })

  test("falls back to HOME and previews init without writing", async () => {
    const { root, home, env } = await fixture()
    const fallback = { HOME: home, RULECAST_HOME: env.RULECAST_HOME }
    const preview = await runCli(root, ["init", "--agent", "pi", "--scope", "personal", "--dry-run"], "", fallback)
    expect(preview.code, preview.stderr).toBe(0)
    expect(preview.stdout).toContain("user-wide")
    expect(existsSync(path.join(home, ".pi/agent/settings.json"))).toBe(false)
    const installed = await runCli(root, ["install", "--agent", "pi", "--scope", "personal"], "", fallback)
    expect(installed.code, installed.stderr).toBe(0)
    expect(await read(home, `.pi/agent/${setup}`)).toContain("/skill:rulecast-setup")
    const initialized = await createFixture()
    const initAgent = path.join(home, "init-agent")
    const applied = await runCli(initialized, ["init", "--agent", "pi", "--scope", "personal"], "", {
      ...env,
      PI_CODING_AGENT_DIR: initAgent,
    })
    expect(applied.code, applied.stderr).toBe(0)
    expect(await read(initAgent, setup)).toContain("/skill:rulecast-setup")
    expect(existsSync(path.join(initialized, ".pi"))).toBe(false)
  })

  test("preflights collisions across agents and preserves edits on uninstall", async () => {
    const { root, agent, env } = await fixture()
    await put(agent, setup, "foreign workflow")
    const result = await runCli(
      root,
      ["install", "--agent", "claude-code", "--agent", "pi", "--scope", "personal"],
      "",
      env,
    )
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("protected file collision")
    expect(existsSync(path.join(root, ".claude"))).toBe(false)
    expect(existsSync(path.join(agent, "settings.json"))).toBe(false)
    await rm(path.join(agent, setup))
    const older: Adapter = {
      ...piAdapter,
      install: {
        ...piAdapter.install!,
        files: piAdapter.install!.files.map((file) =>
          file.protected ? { ...file, content: `${file.content}\nOlder release\n` } : file,
        ),
      },
    }
    await installHooks(root, older, "personal", 60_000, true, env)
    expect((await runCli(root, ["install", "--agent", "pi", "--scope", "personal"], "", env)).code).toBe(0)
    expect(await read(agent, setup)).not.toContain("Older release")
    await put(agent, addRule, "edited workflow")
    expect((await runCli(root, ["install", "--agent", "pi", "--scope", "personal"], "", env)).code).toBe(2)
    expect((await runCli(root, ["doctor"], "", env)).stdout).toContain("foreign or edited")
    await runCli(root, ["uninstall", "--agent", "pi", "--scope", "personal"], "", env)
    expect(await read(agent, addRule)).toBe("edited workflow")
    expect(existsSync(path.join(agent, setup))).toBe(false)
  })

  test("foreign references retain generated files until those references are removed", async () => {
    const { root, agent, env } = await fixture()
    await runCli(root, ["install", "--agent", "pi", "--scope", "personal"], "", env)
    await put(agent, "settings.json", JSON.stringify({ extensions: ["./rulecast.ts"], foreign: `read ${setup}` }))
    await runCli(root, ["uninstall", "--agent", "pi", "--scope", "personal"], "", env)
    expect(existsSync(path.join(agent, setup))).toBe(true)
    await put(agent, "settings.json", "{}")
    await runCli(root, ["uninstall", "--agent", "pi", "--scope", "personal"], "", env)
    expect(existsSync(path.join(agent, setup))).toBe(false)
  })
})
