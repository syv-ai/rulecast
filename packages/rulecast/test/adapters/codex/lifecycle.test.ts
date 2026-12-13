import { writeFile } from "node:fs/promises"
import path from "node:path"
import { expect, test } from "vitest"

import { runCli } from "../../helpers/cli"
import { createFixture } from "../../helpers/fixture"

test("child shell changes block child completion and remain visible to the root Stop", async () => {
  const root = await createFixture()
  const session_id = "native-root"
  const child = { agent_id: "native-child", agent_type: "worker" }
  const hook = (hook_event_name: string, extra: Record<string, unknown> = {}) =>
    runCli(root, ["hook", "codex"], JSON.stringify({ cwd: root, session_id, hook_event_name, ...extra }))
  await hook("SessionStart", { source: "startup" })
  const parentTool = { tool_name: "Bash", tool_use_id: "parent-shell", tool_input: { command: "add parent service" } }
  await hook("PreToolUse", parentTool)
  await writeFile(path.join(root, "app/services/parent.py"), "def get():\n    raise HTTPException(401)\n")
  await hook("PostToolUse", { ...parentTool, tool_response: "Process exited with code 0" })
  await hook("SubagentStart", child)
  const tool = {
    ...child,
    tool_name: "Bash",
    tool_use_id: "child-shell",
    tool_input: { command: "update service" },
  }
  await hook("PreToolUse", tool)
  await writeFile(
    path.join(root, "app/services/users.py"),
    "def get():\n    raise HTTPException(404)\n    raise HTTPException(500)\n",
  )
  const edited = await hook("PostToolUse", { ...tool, tool_response: "Process exited with code 0" })
  expect(edited.code).toBe(0)
  expect(JSON.parse(edited.stdout).hookSpecificOutput.additionalContext).toContain("raises HTTPException(500)")
  const childStop = await hook("SubagentStop", { ...child, stop_hook_active: false, last_assistant_message: "Done" })
  expect(childStop.code).toBe(0)
  expect(JSON.parse(childStop.stdout)).toMatchObject({
    decision: "block",
    reason: expect.stringContaining("raises HTTPException(500)"),
  })
  expect(JSON.parse(childStop.stdout).reason).not.toContain("raises HTTPException(401)")
  const rootStop = await hook("Stop", { stop_hook_active: false })
  expect(rootStop.code).toBe(0)
  expect(JSON.parse(rootStop.stdout)).toMatchObject({
    decision: "block",
    reason: expect.stringContaining("raises HTTPException(500)"),
  })
  expect(JSON.parse(rootStop.stdout).reason).toContain("raises HTTPException(401)")
})
