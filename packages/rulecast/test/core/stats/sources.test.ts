import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, test } from "vitest"

import { INJECTED_LOG } from "../../../src/core/stats/injected"
import {
  FINDINGS_LOG,
  FINDINGS_LOG_ROTATED,
  FINDINGS_WEEKLY,
  type FindingsRecord,
  RUN_AGENT,
  writeSegment,
} from "../../../src/core/stats/log"
import {
  directorySource,
  type EvidenceSource,
  localSource,
  mergeRecords,
  readEvidence,
  recordId,
  type SourcedRecord,
} from "../../../src/core/stats/sources"

const record = (at: string, s: string, extra: Partial<FindingsRecord> = {}): FindingsRecord => ({
  v: 1,
  at,
  s,
  a: "main",
  ev: "stop",
  files: [],
  ran: {},
  found: [],
  ign: [],
  ...extra,
})

const A = record("2026-10-01T10:00:00.000Z", "s1", { p: "." })
const B = record("2026-10-01T10:01:00.000Z", "s1", { p: "." })
const RUN = record("2026-10-01T10:02:00.000Z", "run:feat", { a: RUN_AGENT, ev: "run", p: "." })

const jsonl = (records: readonly unknown[]) => records.map((item) => `${JSON.stringify(item)}\n`).join("")
const tempDir = () => mkdtemp(path.join(tmpdir(), "rulecast-sources-"))

async function cacheWith(files: Record<string, string>): Promise<string> {
  const dir = await tempDir()
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(dir, name), text)
  return dir
}

const sourced = (item: FindingsRecord, partition = `session:.:${item.s}`): SourcedRecord => ({
  record: item,
  partition,
})

describe("recordId", () => {
  test("the same record with its keys in another order has the same id; another record does not", () => {
    const reordered = Object.fromEntries(Object.entries(A).reverse())
    expect(recordId(reordered)).toBe(recordId(A))
    expect(recordId(A)).toMatch(/^[0-9a-f]{16}$/)
    expect(recordId(B)).not.toBe(recordId(A))
  })
})

describe("mergeRecords: the G-Set", () => {
  test("a record in two lists is kept once, and the order of the lists does not matter", () => {
    const one = mergeRecords([[sourced(A), sourced(B)], [sourced(A)]])
    const other = mergeRecords([[sourced(A)], [sourced(B), sourced(A)]])
    expect(one.map(({ record }) => record)).toEqual([A, B])
    expect(other.map(({ record }) => record)).toEqual([A, B])
  })

  test("sorted by time; records of the same millisecond keep their order", () => {
    const at = "2026-10-01T09:00:00.000Z"
    const edit = record(at, "s1", { ev: "edit", files: ["x"] })
    const stop = record(at, "s1")
    const merged = mergeRecords([[sourced(B), sourced(edit), sourced(stop)]])
    expect(merged.map(({ record }) => record)).toEqual([edit, stop, B])
  })
})

describe("readEvidence", () => {
  test("the local cache: both log files, oldest first, each record in its session's partition", async () => {
    const dir = await cacheWith({ [FINDINGS_LOG_ROTATED]: jsonl([A]), [FINDINGS_LOG]: jsonl([B]) })
    const evidence = await readEvidence([localSource(dir)], { project: "." })
    expect(evidence.records).toEqual([sourced(A, "session:.:s1"), sourced(B, "session:.:s1")])
    expect(evidence.sources).toEqual([{ label: "local", records: 2, skipped: 0 }])
  })

  test("a record without a project is the project's", async () => {
    const { p: _, ...old } = A
    const dir = await cacheWith({ [FINDINGS_LOG]: jsonl([old]) })
    const evidence = await readEvidence([localSource(dir)], { project: "packages/api" })
    expect(evidence.records).toEqual([{ record: old, partition: "session:packages/api:s1" }])
  })

  test("a directory: each segment its own partition, a copied cache by session; another project's records dropped", async () => {
    const dir = await tempDir()
    const segment = await writeSegment(dir, [RUN, { ...RUN, p: "packages/api" }])
    await writeFile(path.join(dir, FINDINGS_LOG), jsonl([A]))
    const id = path.basename(segment).slice("findings-".length, -".jsonl".length)
    const evidence = await readEvidence([directorySource(dir)], { project: "." })
    expect(evidence.records).toEqual([sourced(A, "session:.:s1"), sourced(RUN, `segment:${id}`)])
    expect(evidence.sources).toEqual([{ label: dir, records: 2, skipped: 0 }])
  })

  test("only evidence files are read: not the injected log, the weekly summary or anything else", async () => {
    const dir = await cacheWith({
      [INJECTED_LOG]: jsonl([A]),
      [FINDINGS_WEEKLY]: jsonl([A]),
      "findings-notahash.jsonl": jsonl([A]),
      "other.jsonl": jsonl([A]),
    })
    const evidence = await readEvidence([directorySource(dir)], { project: "." })
    expect(evidence.records).toEqual([])
    expect(evidence.sources).toEqual([{ label: dir, records: 0, skipped: 0 }])
  })

  test("subdirectories too, as `gh run download` lays artifacts out; one segment in two folders counts once", async () => {
    const dir = await tempDir()
    for (const artifact of ["records-1", "records-2"]) await mkdir(path.join(dir, artifact))
    const segment = await writeSegment(path.join(dir, "records-1"), [RUN])
    await writeSegment(path.join(dir, "records-2"), [RUN])
    const id = path.basename(segment).slice("findings-".length, -".jsonl".length)
    const evidence = await readEvidence([directorySource(dir)], { project: "." })
    expect(evidence.records).toEqual([sourced(RUN, `segment:${id}`)])
    expect(evidence.sources).toEqual([{ label: dir, records: 1, skipped: 0 }])
  })

  test("a whole cache home contributes nothing: below the directory only segments are read", async () => {
    const dir = await tempDir()
    for (const project of ["a", "b"]) {
      await mkdir(path.join(dir, "projects", project), { recursive: true })
      await writeFile(path.join(dir, "projects", project, FINDINGS_LOG), jsonl([project === "a" ? A : B]))
      await writeFile(path.join(dir, "projects", project, FINDINGS_LOG_ROTATED), jsonl([A]))
    }
    const evidence = await readEvidence([directorySource(dir)], { project: "." })
    expect(evidence.sources).toEqual([{ label: dir, records: 0, skipped: 0 }])
  })

  test("a symlinked segment is read through its link; a linked directory is not followed", async () => {
    const elsewhere = await tempDir()
    const segment = await writeSegment(elsewhere, [RUN])
    const nested = await tempDir()
    await writeSegment(nested, [A])
    const dir = await tempDir()
    await symlink(segment, path.join(dir, path.basename(segment)))
    await symlink(nested, path.join(dir, "linked"), "dir")
    const id = path.basename(segment).slice("findings-".length, -".jsonl".length)
    const evidence = await readEvidence([directorySource(dir)], { project: "." })
    expect(evidence.records).toEqual([sourced(RUN, `segment:${id}`)])
  })

  test("in a subdirectory, too, only evidence files are read", async () => {
    const dir = await tempDir()
    await mkdir(path.join(dir, "artifact"))
    for (const name of [INJECTED_LOG, FINDINGS_WEEKLY, "findings-notahash.jsonl", "other.jsonl"]) {
      await writeFile(path.join(dir, "artifact", name), jsonl([A]))
    }
    const evidence = await readEvidence([directorySource(dir)], { project: "." })
    expect(evidence.sources).toEqual([{ label: dir, records: 0, skipped: 0 }])
  })

  test("a malformed line is skipped and counted, never fatal", async () => {
    const dir = await cacheWith({ [FINDINGS_LOG]: `${jsonl([A])}{"v":1,\nnot json\n${jsonl([B])}` })
    const evidence = await readEvidence([directorySource(dir)], { project: "." })
    expect(evidence.records.map(({ record }) => record)).toEqual([A, B])
    expect(evidence.sources).toEqual([{ label: dir, records: 2, skipped: 2 }])
  })

  test("the same directory named twice is read once and listed once; the same records in two are counted once", async () => {
    const dir = await tempDir()
    await writeSegment(dir, [A, B])
    const copy = await tempDir()
    await writeSegment(copy, [A, B])
    const relative = path.relative(process.cwd(), dir)
    const twice = await readEvidence([directorySource(dir), directorySource(`${dir}/`), directorySource(relative)], {
      project: ".",
    })
    expect(twice.sources).toEqual([{ label: dir, records: 2, skipped: 0 }])
    const both = await readEvidence([directorySource(dir), directorySource(copy)], { project: "." })
    expect(both.records.map(({ record }) => record)).toEqual([A, B])
  })

  test("a segment collected late, with older records, is merged in by time", async () => {
    const dir = await tempDir()
    await writeSegment(dir, [B])
    const late = record("2026-09-01T00:00:00.000Z", "run:old", { a: RUN_AGENT, ev: "run", p: "." })
    await writeSegment(dir, [late])
    const evidence = await readEvidence([directorySource(dir)], { project: "." })
    expect(evidence.records.map(({ record }) => record)).toEqual([late, B])
  })

  test("a directory that does not exist is an error naming it", async () => {
    const missing = path.join(await tempDir(), "nope")
    await expect(readEvidence([directorySource(missing)], { project: "." })).rejects.toThrow(missing)
  })

  test("sources are read in the order given; the first label of a duplicate key wins", async () => {
    const dir = await tempDir()
    await mkdir(dir, { recursive: true })
    const source = (label: string): EvidenceSource => ({
      label,
      key: dir,
      read: async () => ({ records: [sourced(A)], skipped: 0 }),
    })
    const evidence = await readEvidence([source("first"), source("second")], { project: "." })
    expect(evidence.sources).toEqual([{ label: "first", records: 1, skipped: 0 }])
  })
})
