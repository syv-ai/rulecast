import { describe, expect, test } from "vitest"

import { codexAdapter } from "../../../src/adapters/codex/adapter"
import { type Event, emptyDelivery } from "../../../src/core/types"

const payload = (hook_event_name: string, extra: Record<string, unknown> = {}) => ({
  hook_event_name,
  session_id: "synthetic-session",
  cwd: "/workspace",
  ...extra,
})
const event: Event = { kind: "verify", cwd: "/workspace", files: [], session: { id: "synthetic-session" } }
const options = { maxMatchesPerRule: 5 }

const patch = [
  "*** Begin Patch",
  "*** Add File: added with spaces.ts",
  "+export const value = 1",
  "*** Update File: old name.ts",
  "*** Move to: new name.ts",
  "@@",
  "-old",
  "+new",
  "*** Delete File: deleted.ts",
  "*** End Patch",
].join("\n")

describe("Codex native hook input", () => {
  test("starts and compaction have distinct lifecycle effects", async () => {
    expect(await codexAdapter.parse(payload("SessionStart", { source: "startup" }))).toMatchObject({
      event: { kind: "start", session: { id: "synthetic-session" } },
      warmup: true,
    })
    expect(await codexAdapter.parse(payload("SessionStart", { source: "compact" }))).toMatchObject({
      event: { kind: "reset" },
      warmup: false,
    })
    expect(await codexAdapter.parse(payload("UserPromptSubmit", { prompt: "Continue with the task" }))).toMatchObject({
      event: { kind: "prompt" },
    })
    expect(await codexAdapter.parse(payload("Stop", { stop_hook_active: true }))).toMatchObject({
      event: { kind: "verify" },
    })
  })

  test("pairs canonical Bash calls, including a nonzero command completion", async () => {
    const input = { tool_name: "Bash", tool_use_id: "call-7", tool_input: { command: "write-files; false" } }
    expect(await codexAdapter.parse(payload("PreToolUse", input))).toMatchObject({
      event: { kind: "shell-before", command: "write-files; false", toolUseId: "call-7", files: [] },
    })
    expect(
      await codexAdapter.parse(payload("PostToolUse", { ...input, tool_response: "Process exited with code 1" })),
    ).toMatchObject({ event: { kind: "shell-after", toolUseId: "call-7" } })
  })

  test("patch command paths cover additions, updates, deletions and both sides of moves", async () => {
    const input = {
      tool_name: "apply_patch",
      tool_use_id: "patch-1",
      tool_input: { command: patch },
      tool_response: "Success. Updated files.",
    }
    expect(await codexAdapter.parse(payload("PostToolUse", input))).toMatchObject({
      event: { kind: "edit", files: ["added with spaces.ts", "old name.ts", "new name.ts", "deleted.ts"] },
    })
    expect((await codexAdapter.parse(payload("PreToolUse", input)))?.event).toBeNull()
    expect(
      (await codexAdapter.parse(payload("PostToolUse", { ...input, parent_tool_use_id: "outer-shell" })))?.event,
    ).toMatchObject({ kind: "shell-after", toolUseId: "outer-shell", command: patch })
  })

  test("does not start local receipts for remote or review-only calls or infer reads from shell", async () => {
    const input = {
      tool_name: "Bash",
      tool_use_id: "call",
      tool_input: { command: "cat conventions.md" },
      tool_response: "Conventions",
    }
    for (const flag of [{ tool_target_is_remote: true }, { review_only: true }]) {
      expect((await codexAdapter.parse(payload("PreToolUse", { ...input, ...flag })))?.event).toBeNull()
    }
    expect(
      (await codexAdapter.parse(payload("PostToolUse", { ...input, tool_target_is_remote: true })))?.event,
    ).toBeNull()
    expect((await codexAdapter.parse(payload("PostToolUse", input)))?.event?.kind).toBe("shell-after")
  })

  test("unknown and malformed payloads fail open without inventing session ids or patch fields", async () => {
    for (const input of [null, [], {}, payload("Stop", { session_id: "" }), payload("Stop", { cwd: 3 })]) {
      expect(await codexAdapter.parse(input)).toBeNull()
    }
    for (const input of [
      payload("Unknown"),
      payload("Stop"),
      payload("PostToolUse", {
        tool_name: "Bash",
        tool_use_id: "missing-response",
        tool_input: { command: "echo hello" },
      }),
      payload("SessionStart", { source: "unknown" }),
      payload("PreToolUse", { tool_name: "exec_command", tool_input: { command: "echo hello" } }),
      payload("PostToolUse", {
        tool_name: "apply_patch",
        tool_use_id: "patch",
        tool_input: { patch },
        tool_response: "Success",
      }),
      payload("PostToolUse", {
        tool_name: "apply_patch",
        tool_use_id: "patch",
        tool_input: { command: "not a patch" },
        tool_response: "Success",
      }),
    ]) {
      expect((await codexAdapter.parse(input))?.event).toBeNull()
    }
  })
})

describe("Codex native hook output", () => {
  test("delivers model findings and cited sections separately from human notices", async () => {
    const delivery = emptyDelivery()
    delivery.findings = [
      {
        id: "finding",
        status: "new",
        endLine: 1,
        rule: "no-bad",
        file: "a.ts",
        line: 1,
        column: 1,
        message: "Use the safe form",
        severity: "error",
        count: 1,
      },
    ]
    delivery.references = [{ ref: "conventions.md#safe", state: "full", content: "Use the safe form." }]
    delivery.notices = ["Config changed"]
    delivery.warnings = ["Detector unavailable"]
    const output = JSON.parse(codexAdapter.format(delivery, { ...event, kind: "edit" }, options).stdout)
    expect(output.hookSpecificOutput).toMatchObject({ hookEventName: "PostToolUse" })
    expect(output.hookSpecificOutput.additionalContext).toContain("Use the safe form.")
    expect(output.hookSpecificOutput.additionalContext).toContain("conventions.md#safe")
    expect(output.hookSpecificOutput.additionalContext).not.toContain("Config changed")
    expect(output.hookSpecificOutput.additionalContext).not.toContain("Detector unavailable")
    expect(output.systemMessage).toContain("Config changed")
    expect(output.systemMessage).toContain("Detector unavailable")
  })

  test.each(["block", "report", "incomplete"] as const)("%s holds Stop with native decision and reason", (stop) => {
    const delivery = { ...emptyDelivery(), stop }
    const output = codexAdapter.format(delivery, event, options)
    expect(output.exitCode).toBe(0)
    expect(JSON.parse(output.stdout)).toMatchObject({ decision: "block", reason: expect.any(String) })
    expect(JSON.parse(output.stdout).reason.length).toBeGreaterThan(0)
    expect(JSON.parse(output.stdout).hookSpecificOutput).toBeUndefined()
  })

  test("incomplete checks reach the model as a reporting request, not a success or repair request", async () => {
    const delivery = {
      ...emptyDelivery(),
      stop: "incomplete" as const,
      disabled: [{ reason: "linter unavailable", rules: ["lint/safety"], hint: "rulecast doctor" }],
    }
    const output = JSON.parse(codexAdapter.format(delivery, event, options).stdout)
    expect(output.decision).toBe("block")
    expect(output.reason).toContain("linter unavailable")
    expect(output.reason).toContain("final report")
    expect(output.reason).toContain("Do not claim they passed")
    expect(output.systemMessage).toContain("linter unavailable")
  })

  test("the cap lets Stop finish and reports unresolved findings to the user", async () => {
    const delivery = { ...emptyDelivery(), stop: "capReached" as const, agentNotices: ["Unresolved issue"] }
    const output = JSON.parse(codexAdapter.format(delivery, event, options).stdout)
    expect(output.decision).toBeUndefined()
    expect(output.systemMessage).toContain("Unresolved issue")
    expect(codexAdapter.format(emptyDelivery(), event, options)).toEqual({ stdout: "", exitCode: 0 })
  })
})
