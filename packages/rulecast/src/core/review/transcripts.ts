import type { Env } from "../home"
import type { Adapter } from "../types"
import { countLines } from "./sources"

/**
 * The transcripts `rulecast review` lists for the skill to mine, through each adapter's
 * `listSessions` (ports and adapters): the one owner of where transcripts are. Discovery only: lines
 * are counted, no session is parsed, and nothing outside the workspace is listed.
 *
 * Every agent writes its transcript as append-only JSONL, so a line count is a cursor into it (a
 * watermark per partition, `transcript:<harness>:<session>`): a resumed session appends, and only its
 * lines past the cursor are new.
 */
export interface TranscriptRef {
  /** The adapter's name. */
  harness: string
  session: string
  path: string
  /** Whole lines: one still being written is counted once it ends. */
  lines: number
  /** The session running the review: its lines past the report are the review itself, never evidence. */
  running?: true
}

/** By harness, then session. A session removed while it was being counted is left out. */
export async function listTranscripts(
  root: string,
  env: Env,
  adapters: readonly Pick<Adapter, "name" | "listSessions">[],
): Promise<TranscriptRef[]> {
  const refs: TranscriptRef[] = []
  for (const adapter of adapters) {
    for (const { session, path, running } of (await adapter.listSessions?.(root, env)) ?? []) {
      const lines = await countLines(path)
      if (lines !== null) refs.push({ harness: adapter.name, session, path, lines, ...(running ? { running } : {}) })
    }
  }
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
  return refs.sort((a, b) => order(a.harness, b.harness) || order(a.session, b.session))
}
