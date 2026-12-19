import { createReadStream } from "node:fs"
import { readdir, readFile, realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"

import { isNotFound } from "../../core/errors"
import type { TranscriptSession, TranscriptTurn } from "../../core/replay-types"
import type { SessionFile, TranscriptEntry } from "../../core/types"
import { piToolPath } from "./paths"
import { reconstructPiEdit } from "./proposal"

type RecordValue = Record<string, unknown>

interface SessionEntry {
  session: string
  file: string
  modified: number
}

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

export async function piSessionsDir(
  root: string,
  env: Readonly<Record<string, string | undefined>>,
  override?: string,
): Promise<string> {
  const home = env.HOME ?? homedir()
  const resolve = (value: string) => path.resolve(root, value.replace(/^~(?=$|[/\\])/, home))
  const agentDir = resolve(env.PI_CODING_AGENT_DIR || path.join(home, ".pi", "agent"))
  const explicit = override || env.PI_CODING_AGENT_SESSION_DIR
  if (explicit) return resolve(explicit)
  let configured: string | undefined
  for (const file of [path.join(agentDir, "settings.json"), path.join(root, ".pi", "settings.json")]) {
    try {
      const settings = object(JSON.parse(await readFile(file, "utf8")))
      if (typeof settings.sessionDir === "string") configured = settings.sessionDir
    } catch (error) {
      if (!isNotFound(error) && !(error instanceof SyntaxError)) throw error
    }
  }
  return configured
    ? resolve(configured)
    : path.join(agentDir, "sessions", `--${(await realpath(root)).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`)
}

export async function listPiSessions(dir: string, root: string, limit: number): Promise<SessionEntry[]> {
  if (!Number.isSafeInteger(limit) || limit < 1) return []
  const real = await realpath(root)
  const found: SessionEntry[] = []
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch (error) {
    if (isNotFound(error)) return []
    throw error
  }
  for (const name of entries) {
    if (!name.endsWith(".jsonl")) continue
    const file = path.join(dir, name)
    try {
      const info = await stat(file)
      if (!info.isFile()) continue
      for await (const header of records(file)) {
        if (header.type !== "session" || typeof header.cwd !== "string" || typeof header.id !== "string") break
        let cwd = path.resolve(header.cwd)
        try {
          cwd = await realpath(cwd)
        } catch (error) {
          if (!isNotFound(error)) throw error
        }
        if (cwd === real && (header.version === 2 || header.version === 3)) {
          found.push({ session: header.id, file, modified: info.mtimeMs })
        }
        break
      }
    } catch (error) {
      if (!isNotFound(error)) throw error
    }
  }
  return found.sort((a, b) => b.modified - a.modified || a.file.localeCompare(b.file)).slice(0, limit)
}

/** The workspace's sessions (Adapter.listSessions): those started in the root, wherever Pi is set to keep them. */
export async function workspaceSessions(
  root: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<SessionFile[]> {
  const sessions = await listPiSessions(await piSessionsDir(root, env), root, Number.MAX_SAFE_INTEGER)
  return sessions.map(({ session, file }) => ({ session, path: file }))
}

function fullRead(input: RecordValue, result: RecordValue): string | null {
  if (input.offset !== undefined && input.offset !== 1) return null
  if (!Array.isArray(result.content) || result.content.length !== 1) return null
  const part = object(result.content[0])
  if (part.type !== "text" || typeof part.text !== "string") return null
  const truncation = object(object(result.details).truncation)
  if (truncation.truncated === true || truncation.firstLineExceedsLimit === true) return null
  if (/\[(?:Showing lines \d+-\d+ of |\d+ more lines in file\.|Line \d+ is .*exceeds ).*\]/s.test(part.text))
    return null
  return part.text
}

export async function readPiSession(
  entry: SessionEntry,
  root: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<TranscriptSession> {
  const real = await realpath(root)
  const byId = new Map<string, RecordValue>()
  let leaf: RecordValue | undefined
  for await (const record of records(entry.file)) {
    if (record.type === "session" || typeof record.id !== "string") continue
    if (record.parentId !== null && typeof record.parentId !== "string") continue
    byId.set(record.id, record)
    leaf = record
  }
  const branch: RecordValue[] = []
  const seen = new Set<unknown>()
  while (leaf !== undefined && !seen.has(leaf.id)) {
    seen.add(leaf.id)
    branch.push(leaf)
    leaf = typeof leaf.parentId === "string" ? byId.get(leaf.parentId) : undefined
  }
  const turns: TranscriptTurn[] = []
  const known = new Map<string, string>()
  const pending = new Map<string, { name: string; input: RecordValue; turn: TranscriptTurn; aborted: boolean }>()
  let turn: TranscriptTurn | undefined
  let unknown = 0
  for (const record of branch.reverse()) {
    if (record.type !== "message") continue
    const message = object(record.message)
    if (message.role === "user") {
      turn = { index: turns.length, edits: [] }
      turns.push(turn)
    }
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const part of message.content.map(object)) {
        if (
          part.type !== "toolCall" ||
          typeof part.id !== "string" ||
          !["read", "write", "edit"].includes(String(part.name))
        )
          continue
        turn ??= { index: turns.length, edits: [] }
        if (!turns.includes(turn)) turns.push(turn)
        pending.set(part.id, {
          name: String(part.name),
          input: object(part.arguments),
          turn,
          aborted: message.stopReason === "aborted" || message.stopReason === "error",
        })
      }
    }
    if (message.role !== "toolResult" || typeof message.toolCallId !== "string") continue
    const call = pending.get(message.toolCallId)
    if (call === undefined || message.toolName !== call.name) continue
    pending.delete(message.toolCallId)
    const absolute = piToolPath(call.input.path, real, env)
    if (absolute === null) continue
    const file = path.relative(real, absolute)
    if (!file || file === ".." || file.startsWith(`..${path.sep}`) || path.isAbsolute(file)) continue
    if (message.isError !== false || call.aborted) {
      if (call.name === "write" || call.name === "edit") known.delete(file)
      continue
    }
    if (call.name === "read") {
      const content = fullRead(call.input, message)
      if (content !== null) known.set(file, content)
      continue
    }
    const before = known.get(file)
    const after =
      call.name === "write"
        ? typeof call.input.content === "string"
          ? call.input.content
          : undefined
        : before === undefined
          ? undefined
          : reconstructPiEdit(before, call.input)?.content
    if (before === undefined || after === undefined) unknown++
    else call.turn.edits.push({ file, before, after })
    if (after === undefined) known.delete(file)
    else known.set(file, after)
  }
  return {
    session: entry.session,
    modified: entry.modified,
    agents: [{ agent: "main", turns: turns.filter((item) => item.edits.length > 0), unknown }],
  }
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content.trim()
  if (!Array.isArray(content)) return ""
  return content
    .map(object)
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => String(part.text))
    .join("\n")
    .trim()
}

/** The input that says what a tool call was about, in order of preference. */
const PRIMARY_INPUTS = ["path", "command", "pattern", "url"]

/**
 * Adapter.readTranscript: lines `fromLine` up to `toLine` (0-based, `toLine` not read) that lie on the
 * session's active branch. A Pi session is a tree (`parentId`); a branch the developer abandoned is
 * not what the agent last did, so its entries would put the wrong context before a message. The
 * branch is the path from the last entry before `toLine` back to the root. The developer's words are
 * user messages; Pi records no answer to a question or rejection feedback rulecast has seen, so
 * none is recognised yet.
 */
export async function* readTranscript(file: string, fromLine: number, toLine: number): AsyncGenerator<TranscriptEntry> {
  if (toLine <= fromLine) return
  const stream = createReadStream(file, { encoding: "utf8" })
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  const byId = new Map<string, { line: number; record: RecordValue }>()
  let leaf: string | undefined
  let line = -1
  try {
    for await (const text of lines) {
      line++
      if (line >= toLine) break
      let record: RecordValue
      try {
        record = object(JSON.parse(text))
      } catch {
        continue
      }
      if (record.type === "session" || typeof record.id !== "string") continue
      byId.set(record.id, { line, record })
      leaf = record.id
    }
  } finally {
    lines.close()
    stream.destroy()
  }
  const branch: { line: number; record: RecordValue }[] = []
  const seen = new Set<string>()
  for (let at = leaf; at !== undefined && !seen.has(at); ) {
    seen.add(at)
    const node = byId.get(at)
    if (node === undefined) break
    branch.push(node)
    at = typeof node.record.parentId === "string" ? node.record.parentId : undefined
  }
  for (const { line: at, record } of branch.reverse()) {
    if (at < fromLine || record.type !== "message") continue
    const time = typeof record.timestamp === "string" ? record.timestamp : null
    const message = object(record.message)
    if (message.role === "user") {
      const said = messageText(message.content)
      // A skill or template Pi expanded into the message (`<skill …>`) is not the developer's words.
      if (said !== "" && !said.startsWith("<")) yield { line: at, at: time, by: "developer", via: "prompt", text: said }
    } else if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const part of message.content.map(object)) {
        if (part.type === "text" && typeof part.text === "string" && part.text.trim() !== "") {
          yield { line: at, at: time, by: "agent", text: part.text.trim() }
        } else if (part.type === "toolCall" && typeof part.name === "string") {
          const args = object(part.arguments)
          const key = PRIMARY_INPUTS.find((candidate) => typeof args[candidate] === "string")
          yield { line: at, at: time, by: "agent", text: key === undefined ? part.name : `${part.name} ${args[key]}` }
        }
      }
    }
  }
}
