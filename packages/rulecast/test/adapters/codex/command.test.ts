import { spawnSync } from "node:child_process"
import { chmod, mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { describe, expect, test } from "vitest"

import { HOOK_COMMAND, HOOK_SCRIPT, HOOK_SCRIPT_FILE } from "../../../src/adapters/codex/hook-script"
import { createRepo, git } from "../../helpers/git"
import { breakPathRulecast, LOOKUP_FIXTURES, lookupEnv, lookupSetup } from "../../helpers/lookup"
import { createProject } from "../../helpers/project"

async function installScript(root: string) {
  await mkdir(path.join(root, path.dirname(HOOK_SCRIPT_FILE)), { recursive: true })
  await writeFile(path.join(root, HOOK_SCRIPT_FILE), HOOK_SCRIPT)
}

function run(cwd: string, input: string, env: Record<string, string> = {}) {
  return spawnSync("sh", ["-c", HOOK_COMMAND], {
    cwd,
    input,
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", ...env },
  })
}

describe("Codex generated launcher", () => {
  test.each(LOOKUP_FIXTURES)("$name", async ({ places, runs, installedOnPath, brokenPath }) => {
    const root = await createProject({})
    await installScript(root)
    const setup = lookupSetup(places, root)
    if (brokenPath) breakPathRulecast(setup)
    const result = run(root, '{"hook_event_name":"Stop"}', lookupEnv(setup, installedOnPath))
    expect(result.status).toBe(0)
    expect(result.stdout).toBe(`{"${runs}":true}\n`)
  })

  test("finds the ancestor script from a directory with spaces and forwards native arguments and stdin", async () => {
    const root = await createProject({})
    await installScript(root)
    const nested = path.join(root, "nested folder", "child")
    const bin = path.join(root, "node_modules/.bin")
    await mkdir(nested, { recursive: true })
    await mkdir(bin, { recursive: true })
    await writeFile(path.join(bin, "rulecast"), '#!/bin/sh\nprintf "%s\\n" "$*"\ncat\n')
    await chmod(path.join(bin, "rulecast"), 0o755)
    const input = '{"hook_event_name":"PostToolUse", "tool_name":"Bash"}'
    const result = run(nested, input)
    expect(result.status).toBe(0)
    expect(result.stdout).toBe(`hook codex\n${input}`)
  })

  test("a worktree without its own script or dependencies can use the main checkout", async () => {
    const root = await createRepo({ "tracked.txt": "initial" })
    await installScript(root)
    const bin = path.join(root, "node_modules/.bin")
    await mkdir(bin, { recursive: true })
    await writeFile(path.join(bin, "rulecast"), '#!/bin/sh\nprintf "%s\\n" "$*"\ncat\n')
    await chmod(path.join(bin, "rulecast"), 0o755)
    const holder = await createProject({})
    const worktree = path.join(holder, "linked checkout")
    await git(root, "worktree", "add", "--detach", worktree)
    const result = run(worktree, '{"hook_event_name":"Stop"}')
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('hook codex\n{"hook_event_name":"Stop"}')
  })

  test("missing binaries fail open and tell the user at session start", async () => {
    const root = await createProject({})
    await installScript(root)
    expect(run(root, '{"hook_event_name":"PostToolUse"}')).toMatchObject({ status: 0, stdout: "" })
    const result = run(root, '{"hook_event_name":"SessionStart"}')
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout).systemMessage).toContain("not installed")
  })
})
