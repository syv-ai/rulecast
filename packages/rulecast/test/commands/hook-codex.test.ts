import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { beforeEach, describe, expect, test } from "vitest"

import { runCli } from "../helpers/cli"
import { createFixture } from "../helpers/fixture"
import { forgetSessionRoots, testEnv } from "../helpers/home"

const USERS = "app/services/users.py"
const violation = (status: number) => `def get():\n    raise HTTPException(404)\n    raise HTTPException(${status})\n`

beforeEach(forgetSessionRoots)

function hook(root: string, hook_event_name: string, extra: Record<string, unknown> = {}, unattended = false) {
  return runCli(
    root,
    ["hook", "codex"],
    JSON.stringify({ cwd: root, session_id: "synthetic-codex", hook_event_name, ...extra }),
    unattended ? { ...testEnv, RULECAST_MODE: "unattended" } : testEnv,
  )
}

async function edit(root: string, status: number, unattended = false) {
  await writeFile(path.join(root, USERS), violation(status))
  return hook(
    root,
    "PostToolUse",
    {
      tool_name: "apply_patch",
      tool_use_id: `patch-${status}`,
      tool_input: { command: `*** Begin Patch\n*** Update File: ${USERS}\n@@\n-old\n+new\n*** End Patch` },
      tool_response: "Success. Updated files.",
    },
    unattended,
  )
}

describe("rulecast native Codex hooks", () => {
  test("native installation is shared, repeatable and removable without disturbing foreign hooks", async () => {
    const root = await createFixture()
    const args = ["--agent", "codex"]
    expect((await runCli(root, ["install", ...args])).code).toBe(0)
    const file = path.join(root, ".codex/hooks.json")
    const settings = JSON.parse(await readFile(file, "utf8"))
    settings.hooks.Stop.push({ hooks: [{ type: "command", command: "notify-user" }] })
    await writeFile(file, JSON.stringify(settings))
    expect((await runCli(root, ["install", ...args])).code).toBe(0)
    const before = await readFile(file, "utf8")
    expect((await runCli(root, ["install", ...args])).code).toBe(0)
    expect(await readFile(file, "utf8")).toBe(before)
    expect((await runCli(root, ["uninstall", ...args])).code).toBe(0)
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      hooks: { Stop: [{ hooks: [{ type: "command", command: "notify-user" }] }] },
    })
    expect((await runCli(root, ["install", ...args, "--scope", "personal"])).code).not.toBe(0)
  })

  test("patch findings include cited docs, Stop blocks natively, and only a new prompt renews the attended gate", async () => {
    const root = await createFixture()
    const started = await hook(root, "SessionStart", { source: "startup" })
    expect(started.code).toBe(0)
    const changed = await edit(root, 500)
    const context = JSON.parse(changed.stdout).hookSpecificOutput.additionalContext
    expect(context).toContain("raises HTTPException(500)")
    expect(context).toContain("Services raise domain exceptions.")
    const first = await hook(root, "Stop", { stop_hook_active: false })
    expect(JSON.parse(first.stdout).decision).toBe("block")
    await edit(root, 501)
    const continuation = await hook(root, "Stop", { stop_hook_active: true })
    expect(JSON.parse(continuation.stdout).decision).toBeUndefined()
    await hook(root, "UserPromptSubmit", { prompt: "Please continue", turn_id: "new-turn" })
    const renewed = await hook(root, "Stop", { stop_hook_active: false })
    expect(JSON.parse(renewed.stdout).decision).toBe("block")
  })

  test("a nonzero Bash completion still checks files written before failure", async () => {
    const root = await createFixture()
    await hook(root, "SessionStart", { source: "startup" })
    const tool = { tool_name: "Bash", tool_use_id: "shell-write", tool_input: { command: "write-files; false" } }
    await hook(root, "PreToolUse", tool)
    await writeFile(path.join(root, USERS), violation(503))
    const after = await hook(root, "PostToolUse", { ...tool, tool_response: "Process exited with code 1" })
    expect(after.code).toBe(0)
    const output = JSON.parse(after.stdout)
    expect(output.hookSpecificOutput.hookEventName).toBe("PostToolUse")
    expect(output.hookSpecificOutput.additionalContext).toContain("raises HTTPException(503)")
  })

  test("an intercepted shell patch reconciles its parent receipt and reports findings immediately", async () => {
    const root = await createFixture()
    await hook(root, "SessionStart", { source: "startup" })
    await hook(root, "PreToolUse", {
      tool_name: "Bash",
      tool_use_id: "parent-shell",
      tool_input: { command: "apply_patch <<'PATCH'\n...\nPATCH" },
    })
    await writeFile(path.join(root, USERS), violation(503))
    const after = await hook(root, "PostToolUse", {
      tool_name: "apply_patch",
      tool_use_id: "patch",
      parent_tool_use_id: "parent-shell",
      tool_input: { command: `*** Begin Patch\n*** Update File: ${USERS}\n@@\n-old\n+new\n*** End Patch` },
      tool_response: "Success. Updated files.",
    })
    expect(after.code).toBe(0)
    expect(JSON.parse(after.stdout).hookSpecificOutput.additionalContext).toContain("raises HTTPException(503)")
    await writeFile(path.join(root, USERS), "def get():\n    return None\n")
    const stop = await hook(root, "Stop", { stop_hook_active: false })
    expect(stop.stdout === "" ? {} : JSON.parse(stop.stdout)).not.toHaveProperty("decision", "block")
  })

  test("uninstall preserves a generated bridge referenced by a surviving foreign wrapper", async () => {
    const root = await createFixture()
    expect((await runCli(root, ["install", "--agent", "codex"])).code).toBe(0)
    const file = path.join(root, ".codex/hooks.json")
    const settings = JSON.parse(await readFile(file, "utf8"))
    const wrapper = {
      hooks: [{ type: "command", command: 'env CUSTOM=1 sh "$CODEX_PROJECT_DIR/.codex/hooks/rulecast.sh"' }],
    }
    settings.hooks.Stop.push(wrapper)
    await writeFile(file, JSON.stringify(settings))
    expect((await runCli(root, ["uninstall", "--agent", "codex"])).code).toBe(0)
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ hooks: { Stop: [wrapper] } })
    expect(await readFile(path.join(root, ".codex/hooks/rulecast.sh"), "utf8")).not.toBe("")
    await writeFile(
      file,
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "notify-user" }] }] } }),
    )
    const removed = await runCli(root, ["uninstall", "--agent", "codex"])
    expect(removed.code).toBe(0)
    await expect(readFile(path.join(root, ".codex/hooks/rulecast.sh"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  test("unattended continuations exhaust the repeat budget, request a report, then allow completion", async () => {
    const root = await createFixture()
    await edit(root, 500, true)
    const results = []
    for (let index = 0; index < 4; index++) {
      const stop = await hook(root, "Stop", { stop_hook_active: index > 0 }, true)
      results.push(stop.stdout === "" ? {} : JSON.parse(stop.stdout))
    }
    expect(results.map((result) => result.decision ?? "allow")).toEqual(["block", "block", "block", "allow"])
    expect(results[2].reason).toContain("final report")
  })

  test("malformed and unsupported events fail open", async () => {
    const root = await createFixture()
    for (const input of ["not-json", "null", JSON.stringify({ hook_event_name: "Stop" })]) {
      expect(await runCli(root, ["hook", "codex"], input)).toMatchObject({ code: 0, stdout: "" })
    }
    expect(await hook(root, "Unrecognized")).toMatchObject({ code: 0, stdout: "" })
  })
})
