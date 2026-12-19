import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { readFile } from "node:fs/promises"
import { z } from "zod"

import { isNotFound } from "../errors"
import type { Env } from "../home"
import type { Adapter, TranscriptEntry } from "../types"
import { type DocScope, type DocUnit, docUnitsOf, listDocUnits } from "./docs"

/**
 * What `rulecast review` gives `/rulecast:review` to mine: a projection of each source, never the raw
 * file (a read model, as in CQRS). A transcript is mostly tool output, subagent reports and injected
 * text; the miner needs the developer's own words and just enough of what the agent did before each
 * to tell a convention from a change of mind. Each adapter says what its harness's records mean
 * (`Adapter.readTranscript`, ports and adapters); this module owns what survives and how it is cut.
 */

/** A session's transcript, with the lines a review has not seen: from `fromLine` (0-based) up to `lines`. */
export interface TranscriptSource {
  kind: "transcript"
  id: string
  /** The adapter's name. */
  harness: string
  session: string
  path: string
  fromLine: number
  /** Whole lines at discovery: the cursor `--done` writes, and where reading stops. */
  lines: number
  /** The session running the review: its lines past the report are the review itself, never evidence. */
  running?: true
}

/**
 * A transcript's partition key in the review log. Every agent writes its transcript as append-only
 * JSONL, so a line count is a cursor into it (a watermark per partition).
 */
export const transcriptId = (harness: string, session: string): string => `transcript:${harness}:${session}`

/** The agent entries kept before each of the developer's: what they were answering. */
export const AGENT_CONTEXT = 3
/** An agent entry is context, so it is cut short. */
export const AGENT_CHARS = 300
/** The developer's words are kept whole up to this: past it, a pasted log or file, cut with a pointer to its line. */
export const DEVELOPER_CHARS = 4000
/** About 100k tokens: past it, the skill splits the sources into batches, each mined on its own. */
export const MINER_BUDGET_CHARS = 400_000

const NEWLINE = 0x0a

/**
 * Whole lines: a line still being written is counted once it ends, so a cursor never passes it.
 * Streamed, because a long session's transcript can pass V8's largest string. Null when the file is gone.
 */
export async function countLines(file: string): Promise<number | null> {
  let lines = 0
  try {
    for await (const chunk of createReadStream(file) as AsyncIterable<Buffer>) {
      for (let at = chunk.indexOf(NEWLINE); at !== -1; at = chunk.indexOf(NEWLINE, at + 1)) lines++
    }
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
  return lines
}

function cut(text: string, max: number, marker: string): string {
  return text.length <= max ? text : `${text.slice(0, max)}${marker}`
}

/**
 * Every one of the developer's entries, each after at most `AGENT_CONTEXT` agent entries right before
 * it; agent entries after the last of the developer's answer nothing and are dropped.
 */
export function project(entries: Iterable<TranscriptEntry>): TranscriptEntry[] {
  const out: TranscriptEntry[] = []
  let context: TranscriptEntry[] = []
  for (const entry of entries) {
    if (entry.by === "agent") {
      context.push({ ...entry, text: cut(entry.text, AGENT_CHARS, "…") })
      if (context.length > AGENT_CONTEXT) context.shift()
      continue
    }
    out.push(...context, {
      ...entry,
      // `L` numbers count from 0, as `fromLine` does; a reader counts lines from 1.
      text: cut(
        entry.text,
        DEVELOPER_CHARS,
        `… [cut: the whole message is line ${entry.line + 1} of the transcript file]`,
      ),
    })
    context = []
  }
  return out
}

/** One line per entry, its text's own lines indented under it, so `L<n>` always starts an entry. */
function entryText(entry: TranscriptEntry): string {
  const head =
    entry.by === "developer"
      ? `L${entry.line} developer (${entry.via}, ${entry.at ?? "no time"}): `
      : `L${entry.line} agent: `
  return `${head}${entry.text.replace(/\n/g, "\n    ")}`
}

export function renderTranscript(source: TranscriptSource, entries: readonly TranscriptEntry[]): string {
  const header = `== ${source.id} session ${source.session} lines ${source.fromLine}-${source.lines} of ${source.path}`
  return [header, ...entries.map(entryText)].join("\n")
}

/**
 * A memory or a doc section: edited, not appended, so it is content-addressed. Its id is a hash of
 * its text, the key `--done` marks: an edit makes a new unit, the same text in two places is one,
 * and a section that moved without changing is not mined again.
 */
export interface UnitSource {
  kind: "memory" | "doc"
  id: string
  /** A memory's absolute path; a doc's, relative to the workspace's topmost config. */
  path: string
  /** A memory's: the adapter that keeps it, and its file name. */
  harness?: string
  name?: string
  /** A doc's: its heading path, outermost first, and the line it starts on. */
  heading?: string[]
  line?: number
  text: string
}

/** What discovery finds, before any is filtered by the review log's cursors or projected. */
export type SourceRef = TranscriptSource | UnitSource

/** As the report lists it: sized, and without a unit's text, which `--sources` prints. */
export type Source =
  (TranscriptSource & { developerTurns: number; chars: number }) | (Omit<UnitSource, "text"> & { chars: number })

export const contentId = (text: string): string =>
  `content:${createHash("sha256").update(text).digest("hex").slice(0, 16)}`

/** Read back from a saved report by `--sources`. */
export const sourceSchema = z.union([
  z.object({
    kind: z.literal("transcript"),
    id: z.string(),
    harness: z.string(),
    session: z.string(),
    path: z.string(),
    fromLine: z.number().int().nonnegative(),
    lines: z.number().int().nonnegative(),
    running: z.literal(true).optional(),
    developerTurns: z.number().int().nonnegative(),
    chars: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.enum(["memory", "doc"]),
    id: z.string(),
    path: z.string(),
    harness: z.string().optional(),
    name: z.string().optional(),
    heading: z.array(z.string()).optional(),
    line: z.number().int().optional(),
    chars: z.number().int().nonnegative(),
  }),
]) satisfies z.ZodType<Source>

type Discovering = readonly Pick<Adapter, "name" | "listSessions" | "listMemories" | "readTranscript">[]

const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * The workspace's transcripts, listed from each directory (a session started in a nested project is
 * found from its root) and once each, with their whole lines now. A session removed while it was
 * being counted is left out.
 */
export async function discoverTranscripts(
  dirs: readonly string[],
  env: Env,
  adapters: readonly Pick<Adapter, "name" | "listSessions">[],
): Promise<TranscriptSource[]> {
  const found = new Map<string, TranscriptSource>()
  for (const dir of dirs) {
    for (const adapter of adapters) {
      for (const { session, path: file, running } of (await adapter.listSessions?.(dir, env)) ?? []) {
        const id = transcriptId(adapter.name, session)
        if (found.has(id)) continue
        const lines = await countLines(file)
        if (lines === null) continue
        found.set(id, {
          kind: "transcript",
          id,
          harness: adapter.name,
          session,
          path: file,
          fromLine: 0,
          lines,
          ...(running ? { running } : {}),
        })
      }
    }
  }
  return [...found.values()].sort((a, b) => order(a.harness, b.harness) || order(a.session, b.session))
}

const docSource = (unit: DocUnit): UnitSource => ({
  kind: "doc",
  id: contentId(unit.text),
  path: unit.path,
  heading: unit.heading,
  line: unit.line,
  text: unit.text,
})

/**
 * Every source of the workspace: transcripts (by harness, then session), memories, then doc sections
 * by path and line, each unit once. Cheap: lines are counted and units hashed, nothing projected.
 * `top` is the workspace's topmost config: docs are listed under it, relative to it.
 */
export async function discoverSources(input: {
  top: string
  dirs: readonly string[]
  env: Env
  adapters: Discovering
  docs: DocScope
}): Promise<SourceRef[]> {
  const units = new Map<string, UnitSource>()
  for (const dir of input.dirs) {
    for (const adapter of input.adapters) {
      for (const memory of (await adapter.listMemories?.(dir, input.env)) ?? []) {
        let text: string
        try {
          text = (await readFile(memory.path, "utf8")).trim()
        } catch (error) {
          if (isNotFound(error)) continue
          throw error
        }
        const id = contentId(text)
        if (text === "" || units.has(id)) continue
        units.set(id, { kind: "memory", id, path: memory.path, harness: adapter.name, name: memory.name, text })
      }
    }
  }
  for (const unit of await listDocUnits(input.top, input.docs)) {
    const source = docSource(unit)
    if (!units.has(source.id)) units.set(source.id, source)
  }
  return [...(await discoverTranscripts(input.dirs, input.env, input.adapters)), ...units.values()]
}

async function projected(source: TranscriptSource, adapters: Discovering): Promise<TranscriptEntry[]> {
  const read = adapters.find((adapter) => adapter.name === source.harness)?.readTranscript
  if (read === null || read === undefined) return []
  const entries: TranscriptEntry[] = []
  for await (const entry of read(source.path, source.fromLine, source.lines)) entries.push(entry)
  return project(entries)
}

function unitHeader(source: Omit<UnitSource, "text">): string {
  return source.kind === "memory"
    ? `== ${source.id} memory ${source.harness} ${source.name}`
    : `== ${source.id} doc ${source.path}${source.heading?.length ? ` › ${source.heading.join(" › ")}` : ""}`
}

const renderUnit = (source: UnitSource): string => `${unitHeader(source)}\n${source.text}`

/** Each source as the report lists it: a transcript's developer turns and every source's rendered size. */
export async function sizeSources(refs: readonly SourceRef[], adapters: Discovering): Promise<Source[]> {
  const out: Source[] = []
  for (const ref of refs) {
    if (ref.kind === "transcript") {
      const entries = await projected(ref, adapters)
      const developerTurns = entries.filter((entry) => entry.by === "developer").length
      out.push({ ...ref, developerTurns, chars: developerTurns === 0 ? 0 : renderTranscript(ref, entries).length })
    } else {
      const { text, ...listed } = ref
      out.push({ ...listed, chars: renderUnit(ref).length })
    }
  }
  return out
}

/** A unit's text now, or null when it changed (or went) since the report listed it. */
async function unitNow(source: Omit<UnitSource, "text">, top: string): Promise<string | null> {
  if (source.kind === "memory") {
    try {
      const text = (await readFile(source.path, "utf8")).trim()
      return contentId(text) === source.id ? text : null
    } catch (error) {
      if (isNotFound(error)) return null
      throw error
    }
  }
  const unit = (await docUnitsOf(top, source.path)).find((candidate) => contentId(candidate.text) === source.id)
  return unit?.text ?? null
}

/**
 * The projection of each source, as the miner reads it. A transcript is read only up to the report's
 * `lines`, so what arrived since is left for the next review; a unit edited since is left too.
 */
export async function renderSources(sources: readonly Source[], adapters: Discovering, top: string): Promise<string> {
  const out: string[] = []
  for (const source of sources) {
    if (source.kind === "transcript") {
      if (source.developerTurns === 0) continue
      out.push(renderTranscript(source, await projected(source, adapters)))
      continue
    }
    const { chars: _, ...listed } = source
    const text = await unitNow(listed, top)
    out.push(
      text === null
        ? `== ${source.id} changed since the report; left for the next review`
        : renderUnit({ ...listed, text }),
    )
  }
  return out.length === 0 ? "" : `${out.join("\n\n")}\n`
}
