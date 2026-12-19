import { createReadStream } from "node:fs"

import { isNotFound } from "../errors"
import type { TranscriptEntry } from "../types"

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
      text: cut(entry.text, DEVELOPER_CHARS, `… [cut; full text on line ${entry.line}]`),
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
  const header = `== ${source.id} session ${source.session} lines ${source.fromLine}-${source.lines}`
  return [header, ...entries.map(entryText)].join("\n")
}
