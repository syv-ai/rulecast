import { z } from "zod"

import type { AdapterInput, Event } from "../../core/types"
import { reconstructCodexPatch } from "./patch"

const common = z.object({
  hook_event_name: z.string(),
  cwd: z.string().min(1),
  session_id: z.string().min(1),
  agent_id: z.string().min(1).optional(),
  agent_type: z.string().optional(),
  source: z.string().optional(),
  prompt: z.string().optional(),
  stop_hook_active: z.boolean().optional(),
  tool_name: z.string().optional(),
  tool_use_id: z.string().min(1).optional(),
  parent_tool_use_id: z.string().min(1).optional(),
  tool_target_is_remote: z.boolean().optional(),
  review_only: z.boolean().optional(),
  tool_input: z.unknown().optional(),
})

const commandInput = z.object({ command: z.string() })

function nativeSession(value: z.infer<typeof common>): Event["session"] {
  const { session_id: id, agent_id: agentId, hook_event_name: hook } = value
  const lifecycle = hook === "SubagentStart" || hook === "SubagentStop"
  return agentId === undefined || (agentId === id && !lifecycle) ? { id } : { id, agentId }
}

function patchPaths(patch: string): string[] {
  const lines = patch.replaceAll("\r\n", "\n").trimEnd().split("\n")
  if (lines[0] !== "*** Begin Patch" || lines.at(-1) !== "*** End Patch") return []
  const paths = new Set<string>()
  for (const line of lines.slice(1, -1)) {
    const match = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/.exec(line)
    if (match !== null && !match[1]!.includes("\0")) paths.add(match[1]!)
  }
  return [...paths]
}

export function parseCodex(input: unknown): AdapterInput | null {
  const parsed = common.safeParse(input)
  if (!parsed.success) return null
  const value = parsed.data
  const { cwd, hook_event_name: hook } = value
  const session = nativeSession(value)
  const base = { cwd, files: [] as string[], session }
  const result = (event: Event | null, warmup = false): AdapterInput => ({
    cwd,
    event,
    warmup,
    ...(value.agent_type ? { agentType: value.agent_type } : {}),
  })
  switch (hook) {
    case "SessionStart":
      if (value.source === "compact") return result({ ...base, kind: "reset" })
      if (["startup", "resume", "clear", "fork"].includes(value.source ?? "")) {
        return result({ ...base, kind: "start" }, true)
      }
      return result(null)
    case "UserPromptSubmit":
      return result(typeof value.prompt === "string" ? { ...base, kind: "prompt" } : null)
    case "SubagentStart":
      return result(value.agent_id !== undefined && value.agent_type ? { ...base, kind: "agent-start" } : null)
    case "SubagentStop":
      if (value.agent_id === undefined || !value.agent_type) return result(null)
      return result(typeof value.stop_hook_active === "boolean" ? { ...base, kind: "verify" } : null)
    case "Stop":
      return result(typeof value.stop_hook_active === "boolean" ? { ...base, kind: "verify" } : null)
    case "PreToolUse":
    case "PostToolUse": {
      if (hook === "PostToolUse" && !Object.hasOwn(input as object, "tool_response")) return result(null)
      if (value.tool_target_is_remote === true || value.review_only === true) return result(null)
      const command = commandInput.safeParse(value.tool_input)
      if (!command.success || value.tool_use_id === undefined) return result(null)
      if (value.tool_name === "Bash") {
        return result({
          ...base,
          kind: hook === "PreToolUse" ? "shell-before" : "shell-after",
          toolUseId: value.tool_use_id,
          command: command.data.command,
        })
      }
      if (hook === "PostToolUse" && value.tool_name === "apply_patch") {
        if (value.parent_tool_use_id !== undefined) {
          return result({
            ...base,
            kind: "shell-after",
            toolUseId: value.parent_tool_use_id,
            command: command.data.command,
          })
        }
        const files = patchPaths(command.data.command)
        return result(files.length > 0 ? { ...base, kind: "edit", files, toolUseId: value.tool_use_id } : null)
      }
      return result(null)
    }
    default:
      return result(null)
  }
}

export async function parseCodexGuard(input: unknown): Promise<AdapterInput | null> {
  const parsed = parseCodex(input)
  const value = common.safeParse(input)
  if (!value.success || parsed === null) return parsed
  const data = value.data
  if (data.hook_event_name !== "PreToolUse" || data.tool_name !== "apply_patch") return parsed
  if (data.tool_target_is_remote === true || data.review_only === true || data.tool_use_id === undefined) return parsed
  const command = commandInput.safeParse(data.tool_input)
  if (!command.success) return parsed
  const proposals = await reconstructCodexPatch(command.data.command, data.cwd, true)
  if (proposals === null || proposals.length === 0) return parsed
  const intents = proposals.map(({ file, proposal, snapshots }) => ({
    file,
    intent: { reconstructed: { ...proposal, snapshots: snapshots! } },
  }))
  return {
    ...parsed,
    event: {
      kind: "guard",
      cwd: data.cwd,
      files: intents.map(({ file }) => file),
      session: nativeSession(data),
      intent: intents[0]!.intent,
      intents,
    },
  }
}
