import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { renderAgentText, repeatedLine } from "../../core/delivery/render-agent"
import type { Adapter, AdapterInput, Event } from "../../core/types"
import { reconstructPiEdit } from "./proposal"
import { piInstall } from "./settings"

const objectOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

function toolPath(value: unknown, cwd: string): string | null {
  if (typeof value !== "string") return null
  let file = value.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ")
  if (file.startsWith("@")) file = file.slice(1)
  if (file === "~" || file.startsWith("~/")) file = resolve(homedir(), file.slice(2))
  try {
    if (file.startsWith("file://")) file = fileURLToPath(file)
    return resolve(cwd, file)
  } catch {
    return null
  }
}

export const piAdapter: Omit<Adapter, "parse"> & { parse(input: unknown): Promise<AdapterInput | null> } = {
  name: "pi",
  label: "Pi",
  maxContextChars: null,
  restoredFiles: 0,
  async parse(input) {
    const value = objectOf(input)
    const cwd = typeof value.cwd === "string" ? value.cwd : ""
    const eventName = typeof value.event === "string" ? value.event : ""
    if (!cwd || !eventName) return null
    const sessionId = typeof value.sessionId === "string" ? value.sessionId : "pi"
    const base = { cwd, files: [] as string[], session: { id: sessionId } }
    let event: Event | null = null
    if (eventName === "session_start") event = { ...base, kind: "start" }
    if (eventName === "session_compact") event = { ...base, kind: "reset" }
    if (eventName === "input" && (value.source === "interactive" || value.source === "rpc")) {
      event = { ...base, kind: "prompt" }
    }
    if (eventName === "agent_before_settle" && value.outcome === "completed") event = { ...base, kind: "verify" }
    const params = objectOf(value.input)
    const file = toolPath(params.path, cwd)
    if ((eventName === "tool_call" || eventName === "tool_result") && value.toolName === "bash") {
      event = {
        ...base,
        kind: eventName === "tool_call" ? "shell-before" : "shell-after",
        ...(typeof params.command === "string" ? { command: params.command } : {}),
        ...(typeof value.toolCallId === "string" ? { toolUseId: value.toolCallId } : {}),
        ...(eventName === "tool_result" ? { failed: value.isError === true } : {}),
      }
    }
    if (eventName === "tool_call" && file !== null) {
      if (value.toolName === "write" && typeof params.content === "string") {
        event = { ...base, files: [file], kind: "guard", intent: { content: params.content } }
      }
      if (value.toolName === "edit") {
        try {
          const before = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readFile(file))
          const proposal = reconstructPiEdit(before, params)
          if (proposal !== null)
            event = {
              ...base,
              files: [file],
              kind: "guard",
              intent: { reconstructed: { ...proposal, snapshots: [{ file, content: before }] } },
            }
        } catch {}
      }
    }
    if (eventName === "tool_result") {
      if (value.toolName === "read" && file) {
        const details = objectOf(value.details)
        const complete =
          value.isError === false &&
          params.limit === undefined &&
          (params.offset === undefined || params.offset === 1) &&
          details.truncation === undefined &&
          Array.isArray(value.content) &&
          value.content.length > 0 &&
          value.content.every((part) => objectOf(part).type === "text")
        event = { ...base, files: [file], kind: "touch", completeRead: complete, failed: value.isError === true }
      }
      if ((value.toolName === "write" || value.toolName === "edit") && file && value.isError !== true) {
        event = { ...base, files: [file], kind: "edit" }
      }
    }
    return { cwd, event, warmup: eventName === "session_start" }
  },
  format(delivery, event, options) {
    let context = renderAgentText(delivery, { ...options, warnings: false, notices: false })
    const notices = [...delivery.warnings, ...(delivery.notices ?? [])]
    const continuation = event.kind === "verify" && ["block", "report", "incomplete"].includes(delivery.stop ?? "")
    if (continuation) {
      const instruction =
        delivery.stop === "block"
          ? "Address these findings before finishing. If a finding is wrong, explain why rather than changing valid code."
          : delivery.stop === "report"
            ? "Record the remaining findings as unresolved in your final report, with the reason, then finish."
            : "Some configured checks did not run. State this limitation in your final report, then finish."
      context = [context, instruction, ...(delivery.disabled ?? []).map((group) => JSON.stringify(group))]
        .filter(Boolean)
        .join("\n\n")
    }
    if (event.kind === "verify" && !continuation) {
      const repeats = repeatedLine(delivery, true)
      if (repeats) notices.push(repeats)
      if (delivery.stop === "capReached")
        notices.push("The rulecast stop limit was reached; remaining findings did not hold the agent.")
    }
    const blocked = event.kind === "guard" && delivery.findings.length > 0
    return {
      modelText: context,
      stdout: JSON.stringify({
        ...(blocked ? { block: true, reason: context } : {}),
        ...(!blocked && context ? { context } : {}),
        ...(continuation ? { continue: true } : {}),
        ...(notices.length ? { notice: notices.join("\n") } : {}),
      }),
      exitCode: 0,
    }
  },
  install: piInstall,
}
