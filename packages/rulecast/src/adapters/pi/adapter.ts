import type { Adapter, Delivery, Event } from "../../core/types"
import { renderAgentText } from "../../core/delivery/render-agent"

export const piAdapter: Adapter = {
  name: "pi",
  label: "Pi",
  maxContextChars: null,
  restoredFiles: 0,
  parse(input) {
    if (!input || typeof input !== "object") return null
    const value = input as Record<string, unknown>
    const cwd = typeof value.cwd === "string" ? value.cwd : ""
    const eventName = typeof value.event === "string" ? value.event : ""
    if (!cwd || !eventName) return null
    const sessionId = typeof value.sessionId === "string" ? value.sessionId : "pi"
    const base = { cwd, files: [] as string[], session: { id: sessionId } }
    let event: Event | null = null
    if (eventName === "session_start" || eventName === "session_compact") event = { ...base, kind: "reset" }
    if (eventName === "agent_before_settle") event = { ...base, kind: "verify" }
    if (eventName === "tool_result") {
      const tool = value.toolName
      const params = value.input && typeof value.input === "object" ? value.input as Record<string, unknown> : {}
      const file = typeof params.path === "string" ? params.path : typeof params.file_path === "string" ? params.file_path : null
      if (tool === "read" && file) event = { ...base, files: [file], kind: "touch" }
      if ((tool === "write" || tool === "edit") && file) event = { ...base, files: [file], kind: "edit" }
      if (tool === "bash") event = { ...base, kind: "shell-after", command: typeof params.command === "string" ? params.command : undefined }
    }
    return { cwd, event, warmup: eventName === "session_start" }
  },
  format(delivery: Delivery, _event: Event, options) {
    return { stdout: renderAgentText(delivery, options), exitCode: 0 }
  },
  install: null,
}
