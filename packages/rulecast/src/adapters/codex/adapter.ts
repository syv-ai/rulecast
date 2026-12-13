import type { Adapter, Delivery, Event } from "../../core/types"
import { renderAgentText } from "../../core/delivery/render-agent"

export const codexAdapter: Adapter = {
  name: "codex",
  label: "Codex",
  maxContextChars: null,
  restoredFiles: 0,
  parse(input) {
    if (!input || typeof input !== "object") return null
    const value = input as Record<string, unknown>
    const cwd = typeof value.cwd === "string" ? value.cwd : ""
    const eventName = typeof value.hook_event_name === "string" ? value.hook_event_name : ""
    if (!cwd || !eventName) return null
    const sessionId = typeof value.session_id === "string" ? value.session_id : "codex"
    const base = { cwd, files: [] as string[], session: { id: sessionId } }
    let event: Event | null = null
    if (eventName === "SessionStart") event = { ...base, kind: "start" }
    if (eventName === "Stop") event = { ...base, kind: "verify" }
    if (eventName === "PostToolUse") {
      const tool = value.tool_name
      const params = value.tool_input && typeof value.tool_input === "object" ? value.tool_input as Record<string, unknown> : {}
      if (tool === "apply_patch") {
        const patch = typeof params.patch === "string" ? params.patch : ""
        const files = [...patch.matchAll(/^\*\*(?:Update|Add|Delete) File: (.+)$/gm)].map((match) => match[1]!)
        if (files.length) event = { ...base, files, kind: "edit" }
      }
      if (tool === "exec_command") event = { ...base, kind: "shell-after", command: typeof params.command === "string" ? params.command : undefined }
    }
    return { cwd, event, warmup: eventName === "SessionStart" }
  },
  format(delivery: Delivery, event: Event, options) {
    const text = renderAgentText(delivery, options)
    if (event.kind === "verify" && delivery.stop === "block") return { stdout: JSON.stringify({ decision: "block", reason: text }), exitCode: 0 }
    return { stdout: text, exitCode: 0 }
  },
  install: null,
}
