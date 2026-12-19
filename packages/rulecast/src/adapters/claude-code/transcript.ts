import { createReadStream } from "node:fs"
import { readdir, realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"

import { isNotFound } from "../../core/errors"
import { repositoryTop } from "../../core/git"
import type { TranscriptAgent, TranscriptSession, TranscriptTurn } from "../../core/replay-types"
import type { MemoryFile, SessionFile, TranscriptEntry } from "../../core/types"

export type { TranscriptAgent, TranscriptEdit, TranscriptSession, TranscriptTurn } from "../../core/replay-types"

/**
 * Claude Code's session transcripts, read for `rulecast replay` (shapes recorded from Claude Code
 * 2.1.296, 2026-10-17; test/payloads/claude-code/transcripts/README.md).
 *
 * A session is `<config dir>/projects/<encoded launch dir>/<session id>.jsonl`; each subagent it started is
 * `<session id>/subagents/agent-<id>.jsonl`. An Edit or Write is a `user` record whose
 * `toolUseResult` has `filePath` and `structuredPatch`: Write gives the new `content` (`type`
 * `create` or `update`), Edit gives `oldString`, `newString` and `replaceAll`. Either may carry the
 * file before it as `originalFile`, and often does not (null): then the content is what the session
 * last wrote or fully read, and an edit of a file it never saw whole cannot be rebuilt and is counted
 * as unknown. Changes made through Bash are not in a transcript.
 */
/** `CLAUDE_CONFIG_DIR` replaces `~/.claude` for Claude Code, so it does here. */
export function claudeConfigDir(env: Readonly<Record<string, string | undefined>>): string {
  return env.CLAUDE_CONFIG_DIR ?? path.join(env.HOME ?? homedir(), ".claude")
}

/** Claude Code names a project's directory after its path, every other character a `-`. */
export async function projectTranscriptDir(root: string, configDir: string): Promise<string> {
  const real = await realpath(root)
  return path.join(configDir, "projects", real.replace(/[^A-Za-z0-9]/g, "-"))
}

/**
 * Claude Code keys a session by the directory it was launched in, which may be the root or any
 * directory above it in the same repository: the transcript dirs of the root and of each directory
 * above it up to the git top. Outside git, the root's alone.
 */
export async function projectTranscriptDirs(root: string, configDir: string): Promise<string[]> {
  const real = await realpath(root)
  const top = await realpath(await repositoryTop(real)).catch(() => real)
  const inside = path.relative(top, real)
  if (inside.startsWith("..") || path.isAbsolute(inside)) return [await projectTranscriptDir(real, configDir)]
  const dirs: string[] = []
  for (let dir = real; ; dir = path.dirname(dir)) {
    dirs.push(await projectTranscriptDir(dir, configDir))
    if (dir === top || path.dirname(dir) === dir) break
  }
  return dirs
}

/** The newest `limit` sessions across `dirs`, newest first, by when their transcript last changed. */
export async function listSessions(
  dirs: readonly string[],
  limit: number,
): Promise<{ session: string; file: string; modified: number }[]> {
  const listed = await Promise.all(dirs.map((dir) => sessionsIn(dir)))
  return listed
    .flat()
    .sort((a, b) => b.modified - a.modified)
    .slice(0, limit)
}

/** The workspace's sessions (Adapter.listSessions): those launched in the root or a directory above it in its repository. */
export async function workspaceSessions(
  root: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<SessionFile[]> {
  const sessions = await listSessions(await projectTranscriptDirs(root, claudeConfigDir(env)), Number.MAX_SAFE_INTEGER)
  return sessions.map(({ session, file }) => ({
    session,
    path: file,
    ...(session === env.CLAUDE_CODE_SESSION_ID ? { running: true as const } : {}),
  }))
}

/** The index Claude Code keeps beside the memories: pointers to them, not a memory. */
const MEMORY_INDEX = "MEMORY.md"

/**
 * The workspace's memories (Adapter.listMemories): Claude Code keeps them per launch directory, in
 * `<project transcript dir>/memory/`, one fact a file, so the root's and each directory's above it.
 */
export async function workspaceMemories(
  root: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<MemoryFile[]> {
  const out: MemoryFile[] = []
  for (const dir of await projectTranscriptDirs(root, claudeConfigDir(env))) {
    const memory = path.join(dir, "memory")
    let names: string[]
    try {
      names = await readdir(memory)
    } catch (error) {
      if (isNotFound(error)) continue
      throw error
    }
    for (const name of names.filter((candidate) => candidate.endsWith(".md") && candidate !== MEMORY_INDEX).sort()) {
      out.push({ name, path: path.join(memory, name) })
    }
  }
  return out
}

async function sessionsIn(dir: string): Promise<{ session: string; file: string; modified: number }[]> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    if (isNotFound(error)) return []
    throw error
  }
  return Promise.all(
    names
      .filter((name) => name.endsWith(".jsonl"))
      .map(async (name) => {
        const file = path.join(dir, name)
        return { session: name.slice(0, -".jsonl".length), file, modified: (await stat(file)).mtimeMs }
      }),
  )
}

/** One session, with each of its subagents as an agent of its own. */
export async function readSession(
  entry: { session: string; file: string; modified: number },
  root: string,
): Promise<TranscriptSession> {
  const real = await realpath(root)
  const agents = [{ agent: "main", ...(await readAgent(entry.file, real)) }]
  const subagents = path.join(path.dirname(entry.file), entry.session, "subagents")
  let names: string[] = []
  try {
    names = (await readdir(subagents)).filter((name) => name.endsWith(".jsonl")).sort()
  } catch (error) {
    if (!isNotFound(error)) throw error
  }
  for (const name of names) {
    const agent = name.replace(/^agent-/, "").replace(/\.jsonl$/, "")
    agents.push({ agent, ...(await readAgent(path.join(subagents, name), real)) })
  }
  return { session: entry.session, modified: entry.modified, agents }
}

interface ToolResult {
  type?: string
  filePath?: string
  structuredPatch?: unknown
  content?: string
  originalFile?: string | null
  oldString?: string
  newString?: string
  replaceAll?: boolean
  file?: { filePath?: string; content?: string; startLine?: number; numLines?: number; totalLines?: number }
}

interface TranscriptRecord {
  type?: string
  timestamp?: string
  isMeta?: boolean
  isCompactSummary?: boolean
  message?: { content?: unknown }
  toolUseResult?: unknown
}

interface Part {
  type?: string
  text?: string
  name?: string
  input?: Record<string, unknown>
  content?: unknown
  is_error?: boolean
}

/**
 * What one record says, as `rulecast review` mines it: the developer's own words (a `prompt` they
 * typed, an `answer` to the agent's question, their feedback on a tool call they `rejection`-ed),
 * another session's message (`agent-message`), or what the agent did (`agent`: its text, and each
 * tool call by name and primary input). Everything else says nothing: tool results, subagent
 * reports, injected text (`isMeta`), compaction summaries, commands and notifications (`<…>`).
 */
export interface Classified {
  kind: "prompt" | "answer" | "rejection" | "agent-message" | "agent"
  text: string
  at: string | null
}

const AGENT_MESSAGE = "Another Claude session sent a message:"
const ANSWERED = "User has answered your questions: "
const REJECTED = "The user doesn't want to proceed with this tool use."
const REJECTION_FEEDBACK = "the user said:\n"
const INTERRUPTED = "[Request interrupted by user"
/** The input that says what a tool call was about, in order of preference. */
const PRIMARY_INPUTS = ["file_path", "command", "pattern", "description", "url"]

function asParts(content: unknown): Part[] {
  if (typeof content === "string") return [{ type: "text", text: content }]
  return Array.isArray(content) ? content.filter((part): part is Part => typeof part === "object" && part !== null) : []
}

function resultText(content: unknown): string {
  return asParts(content)
    .map((part) => part.text ?? "")
    .join("\n")
}

/** The developer's answers, from the result's `answers` when present, else from its text. */
function answerText(record: TranscriptRecord, result: string): string {
  const answers = (record.toolUseResult as { answers?: unknown } | undefined)?.answers
  if (typeof answers === "object" && answers !== null && !Array.isArray(answers)) {
    return Object.entries(answers)
      .map(([question, answer]) => `"${question}" = "${String(answer)}"`)
      .join("\n")
  }
  const text = result.slice(ANSWERED.length)
  const end = text.lastIndexOf(". You can now continue")
  return end === -1 ? text : text.slice(0, end)
}

/** The feedback a rejection carries, or null when the developer gave none. */
function rejectionFeedback(result: string): string | null {
  const start = result.indexOf(REJECTION_FEEDBACK)
  if (start === -1) return null
  const feedback = result.slice(start + REJECTION_FEEDBACK.length)
  const end = feedback.indexOf("\n\nNote: ")
  return (end === -1 ? feedback : feedback.slice(0, end)).trim() || null
}

function userRecord(record: TranscriptRecord, at: string | null): Classified[] {
  if (record.isMeta === true || record.isCompactSummary === true) return []
  const out: Classified[] = []
  for (const part of asParts(record.message?.content)) {
    if (part.type === "tool_result") {
      const result = resultText(part.content)
      if (result.startsWith(ANSWERED)) out.push({ kind: "answer", text: answerText(record, result), at })
      else if (part.is_error === true && result.startsWith(REJECTED)) {
        const feedback = rejectionFeedback(result)
        if (feedback !== null) out.push({ kind: "rejection", text: feedback, at })
      }
      continue
    }
    if (part.type !== "text" || part.text === undefined) continue
    const text = part.text.trim()
    if (text === "" || text.startsWith("<") || text.startsWith(INTERRUPTED)) continue
    if (text.startsWith(AGENT_MESSAGE)) {
      const body = text.match(/<agent-message[^>]*>\n?([\s\S]*?)\n?<\/agent-message>/)
      out.push({ kind: "agent-message", text: (body?.[1] ?? text).trim(), at })
    } else out.push({ kind: "prompt", text, at })
  }
  return out
}

function agentRecord(record: TranscriptRecord, at: string | null): Classified[] {
  const out: Classified[] = []
  for (const part of asParts(record.message?.content)) {
    if (part.type === "text" && part.text !== undefined && part.text.trim() !== "") {
      out.push({ kind: "agent", text: part.text.trim(), at })
    } else if (part.type === "tool_use" && part.name !== undefined) {
      const key = PRIMARY_INPUTS.find((name) => typeof part.input?.[name] === "string")
      out.push({ kind: "agent", text: key === undefined ? part.name : `${part.name} ${part.input![key]}`, at })
    }
  }
  return out
}

/** One record's words, in the order they appear in it; none for a record that says nothing. */
export function classifyRecord(value: unknown): Classified[] {
  if (typeof value !== "object" || value === null) return []
  const record = value as TranscriptRecord
  const at = typeof record.timestamp === "string" ? record.timestamp : null
  if (record.type === "user") return userRecord(record, at)
  if (record.type === "assistant") return agentRecord(record, at)
  return []
}

/**
 * Adapter.readTranscript: lines `fromLine` up to `toLine` (0-based, `toLine` not read), streamed, so
 * a line past the report, one still being written included, is never read. Another session's message
 * is neither the developer's words nor the agent's, so it is left out.
 */
export async function* readTranscript(file: string, fromLine: number, toLine: number): AsyncGenerator<TranscriptEntry> {
  if (toLine <= fromLine) return
  const lines = createInterface({ input: createReadStream(file, "utf8"), crlfDelay: Number.POSITIVE_INFINITY })
  let line = -1
  try {
    for await (const text of lines) {
      line++
      if (line < fromLine) continue
      if (line >= toLine) break
      let record: unknown
      try {
        record = JSON.parse(text)
      } catch {
        continue
      }
      for (const { kind, text: said, at } of classifyRecord(record)) {
        if (kind === "agent") yield { line, at, by: "agent", text: said }
        else if (kind !== "agent-message") yield { line, at, by: "developer", via: kind, text: said }
      }
    }
  } finally {
    lines.close()
  }
}

/** Where replay starts a turn: a prompt the developer typed, or another session's message. */
function startsTurn(record: TranscriptRecord): boolean {
  if (record.toolUseResult !== undefined) return false
  return classifyRecord(record).some(({ kind }) => kind === "prompt" || kind === "agent-message")
}

/** Edit's own semantics: the first occurrence, or every one with `replaceAll`; null when it is not there. */
function applyEdit(content: string, result: ToolResult): string | null {
  const { oldString, newString } = result
  if (oldString === undefined || newString === undefined || !content.includes(oldString)) return null
  return result.replaceAll === true
    ? content.split(oldString).join(newString)
    : content.replace(oldString, () => newString)
}

/** Lines are streamed: a long session's transcript can pass V8's largest string (abide #21). */
async function readAgent(file: string, root: string): Promise<Omit<TranscriptAgent, "agent">> {
  const turns: TranscriptTurn[] = []
  const known = new Map<string, string | null>()
  let unknown = 0
  let turn: TranscriptTurn | null = null
  const relative = (absolute: string | undefined): string | null => {
    if (absolute === undefined) return null
    const inside = path.relative(root, absolute)
    return inside === "" || inside.startsWith("..") || path.isAbsolute(inside) ? null : inside
  }
  const lines = createInterface({ input: createReadStream(file, "utf8"), crlfDelay: Number.POSITIVE_INFINITY })
  for await (const line of lines) {
    let record: TranscriptRecord
    try {
      record = JSON.parse(line) as TranscriptRecord
    } catch {
      continue
    }
    if (startsTurn(record)) {
      turn = { index: turns.length, edits: [] }
      turns.push(turn)
      continue
    }
    const result = record.toolUseResult
    if (record.type !== "user" || typeof result !== "object" || result === null) continue
    const tool = result as ToolResult
    // A complete Read: the file as the agent saw it.
    if (tool.type === "text" && tool.file !== undefined) {
      const read = relative(tool.file.filePath)
      const whole = tool.file.startLine === 1 && tool.file.numLines === tool.file.totalLines
      if (read !== null && whole && typeof tool.file.content === "string") known.set(read, tool.file.content)
      continue
    }
    if (tool.structuredPatch === undefined) continue
    const edited = relative(tool.filePath)
    if (edited === null) continue
    const before = typeof tool.originalFile === "string" ? tool.originalFile : known.get(edited)
    let after: string | null
    if (tool.type === "create" || tool.type === "update") after = tool.content ?? null
    else after = before === undefined || before === null ? null : applyEdit(before, tool)
    if (after === null || (before === undefined && tool.type !== "create")) {
      // Not judged, but a Write still says what the file is now.
      unknown++
      if (after === null) known.delete(edited)
      else known.set(edited, after)
      continue
    }
    known.set(edited, after)
    if (turn === null) {
      turn = { index: 0, edits: [] }
      turns.push(turn)
    }
    turn.edits.push({ file: edited, before: tool.type === "create" ? null : (before ?? null), after })
  }
  return { turns: turns.filter((candidate) => candidate.edits.length > 0), unknown }
}
