import { createReadStream, type Dirent } from "node:fs"
import { readdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"

import { isNotFound } from "../../core/errors"
import type { TranscriptSession } from "../../core/replay-types"

export function codexSessionsDir(env: Readonly<Record<string, string | undefined>>): string {
  return path.join(env.CODEX_HOME ?? path.join(env.HOME ?? homedir(), ".codex"), "sessions")
}

export async function listCodexSessions(
  dir: string,
  root: string,
  limit: number,
): Promise<{ session: string; file: string; modified: number }[]> {
  const files: string[] = []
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
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(file)
    }
  }
  await walk(dir)
  const found = await Promise.all(
    files.map(async (file) => {
      const metadata = await readHeader(file)
      if (metadata.cwd !== root) return null
      return { session: metadata.id ?? path.basename(file, ".jsonl"), file, modified: (await stat(file)).mtimeMs }
    }),
  )
  return found
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .sort((a, b) => b.modified - a.modified)
    .slice(0, limit)
}

async function readHeader(file: string): Promise<{ id?: string; cwd?: string }> {
  const input = createInterface({
    input: createReadStream(file, { encoding: "utf8", start: 0, end: 65535 }),
    crlfDelay: Infinity,
  })
  try {
    for await (const line of input) {
      try {
        const record = JSON.parse(line) as { type?: string; payload?: { id?: string; cwd?: string } }
        if (record.type === "session_meta") return record.payload ?? {}
      } catch {
        return {}
      }
    }
  } finally {
    input.close()
  }
  return {}
}

export async function readCodexSession(
  entry: { session: string; file: string; modified: number },
  root: string,
): Promise<TranscriptSession> {
  const turns: { index: number; edits: [] }[] = []
  let unknown = 0
  let index = -1
  const lines = createInterface({ input: createReadStream(entry.file, "utf8"), crlfDelay: Infinity })
  for await (const line of lines) {
    let record: {
      type?: string
      payload?: { type?: string; name?: string; arguments?: string; cwd?: string; command?: string }
    }
    try {
      record = JSON.parse(line) as typeof record
    } catch {
      continue
    }
    const payload = record.payload
    if (record.type !== "response_item" || payload?.type !== "function_call") continue
    if (payload.name === "apply_patch" || payload.name === "shell") {
      index++
      turns.push({ index, edits: [] })
      if (payload.name === "apply_patch") {
        const patch = payload.arguments ?? ""
        const targets = [...patch.matchAll(/\*\*\* (?:Update|Add|Delete) File: (.+)/g)]
        unknown += targets.filter((match) => {
          const rel = path.relative(root, path.resolve(root, match[1]!))
          return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)
        }).length
      }
    }
  }
  return { session: entry.session, modified: entry.modified, agents: [{ agent: "main", turns, unknown }] }
}
