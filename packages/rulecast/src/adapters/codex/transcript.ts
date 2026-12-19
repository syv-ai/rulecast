import { createReadStream, type Dirent } from "node:fs"
import { readdir, realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"

import { isNotFound } from "../../core/errors"
import type { TranscriptAgent, TranscriptSession, TranscriptTurn } from "../../core/replay-types"
import type { SessionFile, TranscriptEntry } from "../../core/types"
import { codexPatchPaths, reconstructCodexPatch } from "./patch"

interface SessionEntry {
  session: string
  file: string
  modified: number
  parent?: string
  children?: SessionEntry[]
}

type RecordValue = Record<string, unknown>

function object(value: unknown): RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as RecordValue) : {}
}

async function* records(file: string): AsyncGenerator<RecordValue> {
  const stream = createReadStream(file, { encoding: "utf8" })
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      try {
        yield object(JSON.parse(line))
      } catch {}
    }
  } finally {
    lines.close()
    stream.destroy()
  }
}

export function codexSessionsDir(env: Readonly<Record<string, string | undefined>>): string {
  return path.join(env.CODEX_HOME ?? path.join(env.HOME ?? homedir(), ".codex"), "sessions")
}

export async function listCodexSessions(dir: string, root: string, limit: number): Promise<SessionEntry[]> {
  if (!Number.isSafeInteger(limit) || limit < 1) return []
  const real = await realpath(root)
  const found = new Map<string, SessionEntry>()
  const walk = async (at: string): Promise<void> => {
    let entries: Dirent[]
    try {
      entries = await readdir(at, { withFileTypes: true })
    } catch (error) {
      if (isNotFound(error)) return
      throw error
    }
    for (const entry of entries) {
      const file = path.join(at, entry.name)
      if (entry.isDirectory()) await walk(file)
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          for await (const record of records(file)) {
            if (record.type !== "session_meta") continue
            const metadata = object(record.payload)
            if (typeof metadata.cwd !== "string") break
            let cwd = path.resolve(metadata.cwd)
            try {
              cwd = await realpath(cwd)
            } catch (error) {
              if (!isNotFound(error)) throw error
            }
            if (cwd !== real) break
            const session = typeof metadata.id === "string" ? metadata.id : path.basename(file, ".jsonl")
            const source = object(metadata.source)
            const spawn = object(source.subagent)
            const threadParent = object(spawn.thread_spawn).parent_thread_id
            if (source.internal !== undefined || (source.subagent !== undefined && typeof threadParent !== "string"))
              break
            const parent = threadParent ?? metadata.parent_thread_id
            const candidate: SessionEntry = {
              session,
              file,
              modified: (await stat(file)).mtimeMs,
              ...(typeof parent === "string" ? { parent } : {}),
            }
            if ((found.get(session)?.modified ?? -Infinity) < candidate.modified) found.set(session, candidate)
            break
          }
        } catch (error) {
          if (!isNotFound(error)) throw error
        }
      }
    }
  }
  await walk(dir)
  if (path.basename(dir) === "sessions") await walk(path.join(path.dirname(dir), "archived_sessions"))
  const roots: SessionEntry[] = []
  for (const entry of found.values()) {
    const seen = new Set([entry.session])
    let parent = entry.parent === undefined ? undefined : found.get(entry.parent)
    let cyclic = false
    while (parent !== undefined) {
      if (seen.has(parent.session)) {
        cyclic = true
        break
      }
      seen.add(parent.session)
      parent = parent.parent === undefined ? undefined : found.get(parent.parent)
    }
    const owner = !cyclic && entry.parent !== undefined ? found.get(entry.parent) : undefined
    if (owner === undefined) roots.push(entry)
    else {
      owner.children ??= []
      owner.children.push(entry)
    }
  }
  const modified = (entry: SessionEntry): number => Math.max(entry.modified, ...(entry.children ?? []).map(modified))
  for (const entry of roots) entry.modified = modified(entry)
  return roots.sort((a, b) => b.modified - a.modified || a.file.localeCompare(b.file)).slice(0, limit)
}

/** The workspace's sessions (Adapter.listSessions): those started in the root; a subagent's thread is its parent's. */
export async function workspaceSessions(
  root: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<SessionFile[]> {
  const sessions = await listCodexSessions(codexSessionsDir(env), root, Number.MAX_SAFE_INTEGER)
  return sessions.map(({ session, file }) => ({ session, path: file }))
}

function outputText(output: unknown): string {
  if (typeof output === "string") return output
  if (!Array.isArray(output)) return ""
  return output
    .map(object)
    .filter((part) => part.type === "input_text")
    .map((part) => part.text)
    .join("\n")
}

function succeeded(output: unknown): boolean {
  const text = outputText(output)
  if (/^(?:Exit code: 0\r?\n|(?:Chunk ID: [^\n]+\n)?Wall time: [^\n]+\nProcess exited with code 0\n)/.test(text)) {
    return text.includes("\nOutput:")
  }
  try {
    const result = object(JSON.parse(text))
    return object(result.metadata).exit_code === 0
  } catch {
    return false
  }
}

function patchCall(payload: RecordValue, cwd: string): { patch: string; cwd: string } | null {
  if (payload.name === "apply_patch") {
    if (payload.type === "custom_tool_call" && typeof payload.input === "string") return { patch: payload.input, cwd }
    if (typeof payload.arguments !== "string") return null
    try {
      const args: unknown = JSON.parse(payload.arguments)
      const patch = typeof args === "string" ? args : object(args).patch
      return typeof patch === "string" ? { patch, cwd } : null
    } catch {
      return { patch: payload.arguments, cwd }
    }
  }
  if (
    !["shell", "shell_command", "exec_command"].includes(String(payload.name)) ||
    typeof payload.arguments !== "string"
  )
    return null
  try {
    const args = object(JSON.parse(payload.arguments))
    let command = args.command ?? args.cmd
    if (Array.isArray(command)) {
      if (command.length === 2 && command[0] === "apply_patch" && typeof command[1] === "string") {
        return { patch: command[1], cwd: typeof args.workdir === "string" ? path.resolve(cwd, args.workdir) : cwd }
      }
      if (command.length !== 3 || !["-lc", "-c"].includes(String(command[1]))) return null
      command = command[2]
    }
    if (typeof command !== "string") return null
    const match = /^\s*apply_patch\s*<<\s*'?([A-Za-z_][A-Za-z_0-9]*)'?\s*\r?\n([\s\S]*?)\r?\n\1\s*$/.exec(command)
    if (match === null) return null
    return { patch: match[2]!, cwd: typeof args.workdir === "string" ? path.resolve(cwd, args.workdir) : cwd }
  } catch {
    return null
  }
}

async function readAgent(entry: SessionEntry, root: string): Promise<TranscriptAgent> {
  const turns: TranscriptTurn[] = []
  const known = new Map<string, string | null>()
  const pending = new Map<string, { patch: string; cwd: string; turn: TranscriptTurn; type: unknown }>()
  let turn: TranscriptTurn | undefined
  let cwd = root
  let unknown = 0
  const relative = (file: string): string | null => {
    const rel = path.relative(root, file)
    return rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ? null : rel
  }
  for await (const record of records(entry.file)) {
    const payload = object(record.payload)
    if ((record.type === "session_meta" || record.type === "turn_context") && typeof payload.cwd === "string") {
      cwd = path.resolve(payload.cwd)
      try {
        cwd = await realpath(cwd)
      } catch (error) {
        if (!isNotFound(error)) throw error
      }
    }
    if (record.type === "event_msg" && payload.type === "user_message") {
      turn = { index: turns.length, edits: [] }
      turns.push(turn)
      continue
    }
    if (record.type !== "response_item" || typeof payload.call_id !== "string") continue
    if (payload.type === "custom_tool_call" || payload.type === "function_call") {
      const call = patchCall(payload, cwd)
      if (call !== null) {
        if (turn === undefined) {
          turn = { index: 0, edits: [] }
          turns.push(turn)
        }
        pending.set(payload.call_id, { ...call, turn, type: payload.type })
      }
      continue
    }
    const call = pending.get(payload.call_id)
    if (
      call === undefined ||
      payload.type !== (call.type === "custom_tool_call" ? "custom_tool_call_output" : "function_call_output")
    )
      continue
    pending.delete(payload.call_id)
    try {
      call.cwd = await realpath(call.cwd)
    } catch (error) {
      if (!isNotFound(error)) throw error
    }
    if (!succeeded(payload.output)) {
      for (const file of codexPatchPaths(call.patch)) known.delete(path.resolve(call.cwd, file))
      continue
    }
    const sections = call.patch.trim().split(/(?=^\*\*\* (?:Add|Update|Delete) File: )/m)
    if (codexPatchPaths(call.patch).length === 0) continue
    for (const section of sections.slice(1)) {
      const body = section.replace(/^\*\*\* End Patch[ \t]*\r?\n?$/m, "")
      const patch = `*** Begin Patch\n${body}${body.endsWith("\n") ? "" : "\n"}*** End Patch`
      const targets = codexPatchPaths(patch).map((file) => path.resolve(call.cwd, file))
      const source = targets[0]
      if (source === undefined) continue
      const inside = targets.filter((file) => relative(file) !== null)
      if (inside.length === 0) continue
      const add = section.startsWith("*** Add File: ")
      const deletion = section.startsWith("*** Delete File: ")
      const proposals = await reconstructCodexPatch(patch, call.cwd, false, async (file) => known.get(file) ?? null)
      if (proposals === null || (!add && !known.has(source))) {
        unknown += inside.length
        for (const file of targets) known.delete(file)
        if (deletion) known.set(source, null)
        continue
      }
      for (const proposal of proposals) {
        const rel = relative(proposal.file)
        if (proposal.sourceFile !== undefined) {
          const from = relative(proposal.sourceFile)
          if (from !== null) call.turn.edits.push({ file: from, before: proposal.before, after: "" })
          known.set(proposal.sourceFile, null)
        }
        if (rel !== null) {
          if ((add || proposal.sourceFile !== undefined) && !known.has(proposal.file)) unknown++
          else
            call.turn.edits.push({
              file: rel,
              before: proposal.sourceFile === undefined ? proposal.before : (proposal.destinationBefore ?? null),
              after: proposal.proposal.content,
            })
        }
        known.set(proposal.file, deletion ? null : proposal.proposal.content)
      }
    }
  }
  return {
    agent: entry.parent === undefined ? "main" : entry.session,
    turns: turns.filter((item) => item.edits.length > 0),
    unknown,
  }
}

export async function readCodexSession(entry: SessionEntry, root: string): Promise<TranscriptSession> {
  const real = await realpath(root)
  const agents: TranscriptAgent[] = []
  const visit = async (at: SessionEntry): Promise<void> => {
    agents.push(await readAgent(at, real))
    for (const child of at.children ?? []) await visit(child)
  }
  await visit(entry)
  return { session: entry.session, modified: entry.modified, agents }
}

/** The input that says what a tool call was about, in order of preference. */
const PRIMARY_INPUTS = ["cmd", "command", "path", "file_path", "query", "url"]

function callText(payload: RecordValue): string {
  const name = String(payload.name ?? payload.type)
  if (typeof payload.input === "string") return `${name} ${payload.input.split("\n", 2).join(" ")}`
  if (typeof payload.arguments !== "string") return name
  try {
    const args = object(JSON.parse(payload.arguments))
    const key = PRIMARY_INPUTS.find((candidate) => args[candidate] !== undefined)
    if (key === undefined) return name
    const value = args[key]
    return `${name} ${Array.isArray(value) ? value.join(" ") : String(value)}`
  } catch {
    return name
  }
}

/**
 * Adapter.readTranscript: lines `fromLine` up to `toLine` (0-based, `toLine` not read). The developer's
 * words are `user_message` events only: `response_item` messages with role `user` also carry injected
 * AGENTS.md and `<environment_context>` text. The agent's are its assistant messages and its tool
 * calls. Codex records no answer to a question or rejection feedback rulecast has seen, so none is
 * recognised yet.
 */
export async function* readTranscript(file: string, fromLine: number, toLine: number): AsyncGenerator<TranscriptEntry> {
  if (toLine <= fromLine) return
  const stream = createReadStream(file, { encoding: "utf8" })
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  let line = -1
  try {
    for await (const text of lines) {
      line++
      if (line < fromLine) continue
      if (line >= toLine) break
      let record: RecordValue
      try {
        record = object(JSON.parse(text))
      } catch {
        continue
      }
      const at = typeof record.timestamp === "string" ? record.timestamp : null
      const payload = object(record.payload)
      if (record.type === "event_msg" && payload.type === "user_message" && typeof payload.message === "string") {
        if (payload.message.trim() !== "")
          yield { line, at, by: "developer", via: "prompt", text: payload.message.trim() }
        continue
      }
      if (record.type !== "response_item") continue
      if (payload.type === "message" && payload.role === "assistant" && Array.isArray(payload.content)) {
        const said = payload.content
          .map(object)
          .filter((part) => part.type === "output_text" && typeof part.text === "string")
          .map((part) => String(part.text))
          .join("\n")
          .trim()
        if (said !== "") yield { line, at, by: "agent", text: said }
      } else if (payload.type === "function_call" || payload.type === "custom_tool_call") {
        yield { line, at, by: "agent", text: callText(payload) }
      }
    }
  } finally {
    lines.close()
    stream.destroy()
  }
}
