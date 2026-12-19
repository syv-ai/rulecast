import { createHash } from "node:crypto"
import { type Dirent, realpathSync, statSync } from "node:fs"
import { readdir } from "node:fs/promises"
import path from "node:path"

import { isNotFound, UsageError } from "../errors"
import {
  FINDINGS_LOG,
  FINDINGS_LOG_ROTATED,
  type FindingsRecord,
  readFindingsLog,
  readRecordsFile,
  segmentOf,
} from "./log"

/**
 * Where findings records come from (ports and adapters): the local cache the hooks append to, or a
 * directory of segments a CI job or a cloud run wrote (`rulecast run --records`), which may also hold
 * a copied cache. The core never knows which runtime wrote a record; `readEvidence` merges them all.
 */

/**
 * One record and the partition the review watermark tracks it in (core/review/log.ts):
 * `segment:<id>` for a segment file, which never changes, or `session:<p>:<s>` for a session's
 * records appended in order on one machine.
 */
export interface SourcedRecord {
  record: FindingsRecord
  partition: string
}

export interface EvidenceSource {
  /** Shown to people: `local`, or the directory's path. */
  label: string
  /** The resolved path: two sources with one key are one source, read once and listed once. */
  key: string
  /**
   * Its records, oldest file first, each line in file order; lines that are not a record are
   * skipped and counted. `project`: whose a record without `p` is (FindingsRecord.p).
   */
  read(project: string): Promise<{ records: SourcedRecord[]; skipped: number }>
}

export interface Evidence {
  /** The project's records from every source, merged (`mergeRecords`). */
  records: SourcedRecord[]
  /** Per source, the project's records it held and the lines it skipped. */
  sources: { label: string; records: number; skipped: number }[]
}

const real = (dir: string) => {
  try {
    return realpathSync(dir)
  } catch {
    return path.resolve(dir)
  }
}

/** The partition of a record appended to a session's log; one without `p` is `project`'s. */
export const sessionPartition = (record: FindingsRecord, project: string): string =>
  `session:${record.p ?? project}:${record.s}`

const CACHE_FILES = [FINDINGS_LOG, FINDINGS_LOG_ROTATED]

/** A cache's two log files, rotated first: each record in its session's partition. */
async function cacheRecords(dir: string, project: string): Promise<{ records: SourcedRecord[]; skipped: number }> {
  const log = await readFindingsLog(dir)
  return {
    records: log.records.map((record) => ({ record, partition: sessionPartition(record, project) })),
    skipped: log.skipped,
  }
}

/** The project's local cache (core/home.ts `projectStateDir`): `findings.1.jsonl`, then `findings.jsonl`. */
export function localSource(stateDir: string): EvidenceSource {
  return { label: "local", key: real(stateDir), read: (project) => cacheRecords(stateDir, project) }
}

/**
 * A directory of evidence, and every directory below it, so a CI artifact download (one folder per
 * artifact) is read as it lands: its segments (`findings-<id>.jsonl`), each its own partition, and
 * any copied cache's `findings.jsonl` and `findings.1.jsonl`. A segment is content-addressed, so the
 * same one in two folders is read once. Nothing else in it is read.
 */
export function directorySource(dir: string): EvidenceSource {
  return {
    label: path.resolve(dir),
    key: real(dir),
    async read(project) {
      let entries: Dirent[]
      try {
        entries = await readdir(dir, { recursive: true, withFileTypes: true })
      } catch (error) {
        if (isNotFound(error)) throw new Error(`${path.resolve(dir)}: no such directory`)
        throw error
      }
      const files = entries
        .filter((entry) => entry.isFile())
        .map((entry) => path.join(entry.parentPath, entry.name))
        .sort()
      const caches = new Set(
        files.filter((file) => CACHE_FILES.includes(path.basename(file))).map((file) => path.dirname(file)),
      )
      const read: { records: SourcedRecord[]; skipped: number } = { records: [], skipped: 0 }
      for (const cache of [...caches].sort()) {
        const copied = await cacheRecords(cache, project)
        read.records.push(...copied.records)
        read.skipped += copied.skipped
      }
      const seen = new Set<string>()
      for (const file of files) {
        const segment = segmentOf(path.basename(file))
        if (segment === null || seen.has(segment)) continue
        seen.add(segment)
        const segmentFile = await readRecordsFile(file)
        if (segmentFile === null) continue
        read.records.push(...segmentFile.records.map((record) => ({ record, partition: `segment:${segment}` })))
        read.skipped += segmentFile.skipped
      }
      return read
    },
  }
}

/**
 * The directories `--from` names, resolved against `cwd`, as evidence sources. One that does not
 * exist is a usage error: a CI artifact never downloaded must not read as no evidence.
 */
export function fromSources(dirs: readonly string[], cwd: string): EvidenceSource[] {
  return dirs.map((dir) => {
    const resolved = path.resolve(cwd, dir)
    if (statSync(resolved, { throwIfNoEntry: false })?.isDirectory() !== true) {
      throw new UsageError(`--from ${dir}: no such directory`)
    }
    return directorySource(resolved)
  })
}

/** JSON with every object's keys sorted, so a record's identity does not hang on key order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`
  }
  return JSON.stringify(value)
}

/** A record's identity (content addressing): the first 16 hex of the sha256 of its canonical JSON. */
export const recordId = (record: object): string =>
  createHash("sha256").update(canonical(record)).digest("hex").slice(0, 16)

/**
 * The one merge of evidence: a grow-only set (G-Set) keyed by `recordId`, so collecting the same
 * records twice, from any mix of sources, counts them once. The lists are concatenated in order and
 * stably sorted by time, so records of one millisecond keep their file order, which derive relies
 * on; the first of each id is kept. Nothing is cut by time: derive needs the whole replay.
 */
export function mergeRecords(lists: readonly (readonly SourcedRecord[])[]): SourcedRecord[] {
  const sorted = lists.flat().sort((a, b) => (a.record.at < b.record.at ? -1 : a.record.at > b.record.at ? 1 : 0))
  const seen = new Set<string>()
  return sorted.filter(({ record }) => {
    const id = recordId(record)
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

/**
 * The project's evidence: each source read once (by key, in the order given), its records of
 * another project dropped (a record without `p` is the project's), and all of them merged.
 */
export async function readEvidence(
  sources: readonly EvidenceSource[],
  options: { project: string },
): Promise<Evidence> {
  const read = new Set<string>()
  const lists: SourcedRecord[][] = []
  const listed: Evidence["sources"] = []
  for (const source of sources) {
    if (read.has(source.key)) continue
    read.add(source.key)
    const { records, skipped } = await source.read(options.project)
    const own = records.filter(({ record }) => (record.p ?? options.project) === options.project)
    lists.push(own)
    listed.push({ label: source.label, records: own.length, skipped })
  }
  return { records: mergeRecords(lists), sources: listed }
}
