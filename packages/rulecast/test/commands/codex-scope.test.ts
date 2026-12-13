import { execFileSync, spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { describe, expect, test } from "vitest"

import { codexAdapter } from "../../src/adapters/codex/adapter"
import { installHooks } from "../../src/commands/install"
import type { Adapter } from "../../src/core/types"
import { runCli } from "../helpers/cli"
import { createFixture } from "../helpers/fixture"
import { createRepo } from "../helpers/git"
import { testEnv } from "../helpers/home"
import { createProject } from "../helpers/project"

const read = (root: string, file: string) => readFile(path.join(root, file), "utf8")
async function put(root: string, file: string, text: string) {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true })
  await writeFile(path.join(root, file), text)
}
async function fixture(custom?: string) {
  const root = await createFixture()
  const home = await createProject({})
  const env = { ...testEnv, HOME: home, PI_CODING_AGENT_DIR: path.join(home, ".pi/agent"), CODEX_HOME: custom ?? "" }
  return { root, home, env }
}
const personal = ["--agent", "codex", "--scope", "personal"]
const quote = (text: string) => `'${text.replaceAll("'", "'\"'\"'")}'`

describe("Codex native personal scope", () => {
  test.each(["default", "tilde", "relative", "absolute"])(
    "resolves %s native root and removes only selected owned artifacts",
    async (kind) => {
      const { root, home, env } = await fixture()
      const suffix = "Codex user's home"
      env.CODEX_HOME =
        kind === "default"
          ? ""
          : kind === "tilde"
            ? `~/${suffix}`
            : kind === "relative"
              ? suffix
              : path.join(home, suffix)
      const target =
        kind === "default"
          ? path.join(home, ".codex")
          : kind === "relative"
            ? path.join(root, suffix)
            : path.join(home, suffix)
      const foreign = { hooks: { Stop: [{ hooks: [{ type: "command", command: "notify-user" }] }] }, custom: true }
      await put(target, "hooks.json", JSON.stringify(foreign))
      await put(target, "keep.txt", "keep")
      const installed = await runCli(root, ["install", ...personal], "", env)
      expect(installed.code, installed.stderr).toBe(0)
      expect(installed.stdout).toContain("/hooks")
      expect(installed.stdout).toContain("user-wide")
      expect(existsSync(path.join(target, "hooks/rulecast.sh"))).toBe(true)
      expect(existsSync(path.join(target, ".agents"))).toBe(false)
      expect(existsSync(path.join(root, ".agents"))).toBe(false)
      expect(existsSync(path.join(root, ".codex"))).toBe(false)
      const before = await read(target, "hooks.json")
      expect((await runCli(root, ["install", ...personal], "", env)).code).toBe(0)
      expect(await read(target, "hooks.json")).toBe(before)
      expect((await runCli(root, ["uninstall", "--agent", "codex", "--scope", "shared"], "", env)).code).toBe(0)
      expect(await read(target, "hooks.json")).toBe(before)
      expect((await runCli(root, ["uninstall", ...personal], "", env)).code).toBe(0)
      expect(JSON.parse(await read(target, "hooks.json"))).toEqual(foreign)
      expect(await read(target, "keep.txt")).toBe("keep")
      expect(existsSync(path.join(target, "hooks/rulecast.sh"))).toBe(false)
      expect((await runCli(root, ["uninstall", ...personal], "", env)).code).toBe(0)
    },
  )

  test("upgrades owned scripts, refuses edited or foreign collisions, and preserves edits on removal", async () => {
    const { root, home, env } = await fixture()
    const target = path.join(home, ".codex")
    const older: Adapter = {
      ...codexAdapter,
      install: {
        ...codexAdapter.install!,
        scopes: codexAdapter.install!.scopes.map((entry) =>
          entry.scope === "personal"
            ? { ...entry, files: entry.files!.map((file) => ({ ...file, content: "older script\n" })) }
            : entry,
        ),
      },
    }
    await installHooks(root, older, "personal", 60_000, true, env)
    expect((await runCli(root, ["install", ...personal], "", env)).code).toBe(0)
    expect(await read(target, "hooks/rulecast.sh")).not.toBe("older script\n")
    await put(target, "hooks/rulecast.sh", "my edited script\n")
    const before = await read(target, "hooks.json")
    const result = await runCli(root, ["install", ...personal], "", env)
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("protected file collision")
    expect(await read(target, "hooks.json")).toBe(before)
    const doctor = await runCli(root, ["doctor"], "", env)
    expect(doctor.stdout).toContain("foreign or edited")
    expect((await runCli(root, ["uninstall", ...personal], "", env)).code).toBe(0)
    expect(await read(target, "hooks/rulecast.sh")).toBe("my edited script\n")
    expect((await runCli(root, ["install", ...personal], "", env)).code).toBe(2)
  })

  test("dry-run plans relative personal artifacts without writing or suggesting their commit", async () => {
    const { root, home, env } = await fixture("relative user's codex")
    const result = await runCli(root, ["init", ...personal, "--dry-run", "--format", "json"], "", env)
    expect(result.code, result.stderr).toBe(0)
    const report = JSON.parse(result.stdout)
    expect(
      report.changes.some(
        (change: { file: string; commit: boolean }) =>
          change.file === "relative user's codex/hooks.json" && !change.commit,
      ),
      JSON.stringify(report.changes),
    ).toBe(true)
    expect(existsSync(path.join(root, env.CODEX_HOME))).toBe(false)
    expect(existsSync(path.join(home, ".codex"))).toBe(false)
  })

  test("rejects known overlapping scopes and diagnoses the actual user file without removing either", async () => {
    const { root, home, env } = await fixture()
    expect((await runCli(root, ["install", ...personal], "", env)).code).toBe(0)
    const shared = await runCli(root, ["install", "--agent", "codex"], "", env)
    expect(shared.code).toBe(2)
    expect(shared.stderr).toContain("twice")
    expect(existsSync(path.join(root, ".codex"))).toBe(false)
    const other = await createFixture()
    expect((await runCli(other, ["install", "--agent", "codex"])).code).toBe(0)
    await put(root, ".codex/hooks.json", await read(other, ".codex/hooks.json"))
    const before = await read(home, ".codex/hooks.json")
    const doctor = await runCli(root, ["doctor"], "", env)
    expect(doctor.code).toBe(2)
    expect(doctor.stdout).toContain("Codex hooks twice")
    expect(doctor.stdout).toContain("--agent codex --scope personal here")
    expect(await read(home, ".codex/hooks.json")).toBe(before)
    await put(root, ".codex/hooks.json", before)
    expect((await runCli(root, ["doctor"], "", env)).stdout).toContain("Codex hooks twice")
    expect((await runCli(root, ["uninstall", ...personal], "", env)).code).toBe(0)
    const personalInstall = await runCli(root, ["install", ...personal], "", env)
    expect(personalInstall.code).toBe(2)
    expect(personalInstall.stderr).toContain("twice")
  })

  test("personal preflight detects nested shared hooks; doctor detects ancestor overlap", async () => {
    const { root, home, env } = await fixture()
    await put(root, "nested/.rulecast-config.yaml", "repos: []\n")
    const nested = path.join(root, "nested")
    expect((await runCli(nested, ["install", "--agent", "codex"], "", env)).code).toBe(0)
    const blocked = await runCli(root, ["install", ...personal], "", env)
    expect(blocked.code).toBe(2)
    expect(blocked.stderr).toContain("nested/.codex/hooks.json")
    expect(existsSync(path.join(home, ".codex"))).toBe(false)
    expect((await runCli(nested, ["uninstall", "--agent", "codex"], "", env)).code).toBe(0)
    expect((await runCli(root, ["install", ...personal], "", env)).code).toBe(0)
    const other = await createFixture()
    expect((await runCli(other, ["install", "--agent", "codex"])).code).toBe(0)
    await put(root, ".codex/hooks.json", await read(other, ".codex/hooks.json"))
    const doctor = await runCli(nested, ["doctor"], "", env)
    expect(doctor.stdout).toContain("Codex hooks twice")
    expect(doctor.stdout).toContain("--agent codex --scope shared in ..")
  })

  test("personal preflight from a linked worktree detects nested shared hooks only in the main checkout", async () => {
    const { home, env } = await fixture()
    env.CODEX_HOME = path.join(home, "personal-codex")
    const main = await createRepo({ ".rulecast-config.yaml": "repos: []\n" })
    const linked = path.join(home, "linked")
    execFileSync("git", ["worktree", "add", "--detach", linked], { cwd: main, stdio: "pipe" })
    const nested = path.join(main, "nested")
    await put(nested, ".rulecast-config.yaml", "repos: []\n")
    const installed = await runCli(nested, ["install", "--agent", "codex"], "", env)
    expect(installed.code, installed.stderr).toBe(0)
    const before = await read(nested, ".codex/hooks.json")
    expect(existsSync(path.join(linked, "nested"))).toBe(false)
    const blocked = await runCli(linked, ["install", ...personal], "", env)
    expect(blocked.code, blocked.stderr).toBe(2)
    expect(blocked.stderr).toContain(path.join(nested, ".codex/hooks.json"))
    expect(existsSync(env.CODEX_HOME)).toBe(false)
    expect(await read(nested, ".codex/hooks.json")).toBe(before)
    expect(existsSync(path.join(linked, ".codex"))).toBe(false)
  })

  test("personal installation works from a linked worktree without writing the main checkout; shared remains refused", async () => {
    const { home, env } = await fixture()
    const main = await createRepo({ ".rulecast-config.yaml": "repos: []\n" })
    const linked = path.join(home, "linked")
    execFileSync("git", ["worktree", "add", "--detach", linked], { cwd: main, stdio: "pipe" })
    expect((await runCli(linked, ["install", ...personal], "", env)).code).toBe(0)
    expect(existsSync(path.join(main, ".codex"))).toBe(false)
    expect(existsSync(path.join(linked, ".codex"))).toBe(false)
    const preview = await runCli(linked, ["init", ...personal, "--dry-run"], "", env)
    expect(preview.code, preview.stderr).toBe(0)
    const settings = JSON.parse(await read(home, ".codex/hooks.json"))
    settings.hooks.Stop[0].hooks[0].timeout = 1
    await put(home, ".codex/hooks.json", JSON.stringify(settings))
    const doctor = await runCli(linked, ["doctor"], "", env)
    expect(doctor.stdout).toContain("rulecast install --agent codex --scope personal here")
    const shared = await runCli(linked, ["install", "--agent", "codex"], "", env)
    expect(shared.code).toBe(2)
    expect(shared.stderr).toContain("linked worktree")
    expect((await runCli(linked, ["uninstall", ...personal], "", env)).code).toBe(0)
    expect(existsSync(path.join(main, ".codex"))).toBe(false)
  })

  test("executes the installed personal command through the session project's real CLI and returns native JSON", async () => {
    const { root, home, env } = await fixture()
    env.CODEX_HOME = path.join(home, "Codex user's hooks")
    const cli = path.resolve("src/cli.ts")
    const tsx = path.resolve("node_modules/tsx/dist/cli.mjs")
    await put(
      root,
      "node_modules/.bin/rulecast",
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(tsx)} ${quote(cli)} "$@"\n`,
    )
    await chmod(path.join(root, "node_modules/.bin/rulecast"), 0o755)
    await put(env.CODEX_HOME, "node_modules/.bin/rulecast", "#!/bin/sh\nexit 99\n")
    await chmod(path.join(env.CODEX_HOME, "node_modules/.bin/rulecast"), 0o755)
    expect((await runCli(root, ["install", ...personal], "", env)).code).toBe(0)
    const settings = JSON.parse(await read(env.CODEX_HOME, "hooks.json"))
    const command = settings.hooks.SessionStart[0].hooks[0].command
    const result = spawnSync("sh", ["-c", command], {
      cwd: root,
      env: { ...process.env, ...env },
      input: JSON.stringify({
        cwd: root,
        session_id: "personal-bridge",
        hook_event_name: "SessionStart",
        source: "startup",
      }),
      encoding: "utf8",
    })
    expect(result.status, result.stderr).toBe(0)
    await put(root, "app/services/users.py", "def get():\n    raise HTTPException(404)\n    raise HTTPException(599)\n")
    const edited = spawnSync("sh", ["-c", command], {
      cwd: root,
      env: { ...process.env, ...env },
      input: JSON.stringify({
        cwd: root,
        session_id: "personal-bridge",
        hook_event_name: "PostToolUse",
        tool_name: "apply_patch",
        tool_use_id: "patch-personal",
        tool_input: {
          command: "*** Begin Patch\n*** Update File: app/services/users.py\n@@\n-old\n+new\n*** End Patch",
        },
        tool_response: "Success. Updated files.",
      }),
      encoding: "utf8",
    })
    expect(edited.status, edited.stderr).toBe(0)
    const output = JSON.parse(edited.stdout)
    expect(output.hookSpecificOutput.hookEventName).toBe("PostToolUse")
    expect(output.hookSpecificOutput.additionalContext).toContain("raises HTTPException(599)")
  })
})
