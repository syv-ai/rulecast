import { readFile } from "node:fs/promises"
import { resolve } from "node:path"

import type { Proposal } from "../../core/detection/proposal"

interface Chunk {
  context?: string
  old: string[]
  next: { text: string; added: boolean }[]
  eof: boolean
  contexts: [number, number][]
}

type Operation =
  | { kind: "add"; file: string; content: string }
  | { kind: "delete"; file: string }
  | { kind: "update"; file: string; destination?: string; chunks: Chunk[] }

export interface CodexPatchProposal {
  file: string
  before: string | null
  proposal: Proposal
  sourceFile?: string
  destinationBefore?: string | null
  snapshots?: { file: string; content: string | null }[]
}

function parsePatch(patch: string): Operation[] | null {
  let lines = patch.trim().split(/\r?\n/)
  if (["<<EOF", "<<'EOF'", '<<"EOF"'].includes(lines[0] ?? "") && lines.at(-1)?.endsWith("EOF")) {
    lines = lines.slice(1, -1)
  }
  if (lines[0]?.trim() !== "*** Begin Patch" || lines.at(-1)?.trim() !== "*** End Patch") return null
  const operations: Operation[] = []
  let current: Operation | undefined
  let environment = false
  const complete = () =>
    current?.kind !== "update" ||
    (current.chunks.length > 0 && current.chunks.every((chunk) => chunk.old.length + chunk.next.length > 0))
  for (const line of lines.slice(1, -1)) {
    const marker = current?.kind === "update" ? line.trimEnd() : line.trim()
    if (marker.startsWith("*** Environment ID: ") && operations.length === 0 && !environment) {
      if (marker.slice("*** Environment ID: ".length).trim() === "") return null
      environment = true
      continue
    }
    const header = /^\*\*\* (Add File|Delete File|Update File): (.+)$/.exec(marker)
    if (header !== null) {
      if (!complete() || header[2]!.includes("\0")) return null
      const file = header[2]!
      current =
        header[1] === "Add File"
          ? { kind: "add", file, content: "" }
          : header[1] === "Delete File"
            ? { kind: "delete", file }
            : { kind: "update", file, chunks: [] }
      operations.push(current)
      continue
    }
    if (current?.kind === "add" && line.startsWith("+")) {
      current.content += `${line.slice(1)}\n`
      continue
    }
    if (current?.kind !== "update") return null
    if (marker.startsWith("*** Move to: ") && current.chunks.length === 0 && current.destination === undefined) {
      const destination = marker.slice("*** Move to: ".length)
      if (destination === "" || destination.includes("\0")) return null
      current.destination = destination
      continue
    }
    let chunk = current.chunks.at(-1)
    if (marker === "@@" || marker.startsWith("@@ ")) {
      if (chunk !== undefined && chunk.old.length + chunk.next.length === 0) return null
      chunk = { old: [], next: [], eof: false, contexts: [] }
      if (marker !== "@@") chunk.context = marker.slice(3)
      current.chunks.push(chunk)
      continue
    }
    if (chunk?.eof) {
      if (marker === "") continue
      return null
    }
    if (marker === "*** End of File") {
      if (chunk === undefined || chunk.old.length + chunk.next.length === 0) return null
      chunk.eof = true
      continue
    }
    if (line !== "" && ![" ", "+", "-"].includes(line[0]!)) return null
    if (chunk === undefined) {
      chunk = { old: [], next: [], eof: false, contexts: [] }
      current.chunks.push(chunk)
    }
    const text = line.slice(1)
    if (line === "" || line.startsWith(" ")) chunk.contexts.push([chunk.old.length, chunk.next.length])
    if (!line.startsWith("+")) chunk.old.push(text)
    if (!line.startsWith("-")) chunk.next.push({ text, added: line.startsWith("+") })
  }
  return complete() && operations.length > 0 ? operations : null
}

export function codexPatchPaths(patch: string): string[] {
  const operations = parsePatch(patch)
  if (operations === null) return []
  return [
    ...new Set(
      operations.flatMap((operation) =>
        operation.kind === "update" && operation.destination !== undefined
          ? [operation.file, operation.destination]
          : [operation.file],
      ),
    ),
  ]
}

function normalized(text: string): string {
  return text
    .trim()
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u2018-\u201b]/g, "'")
    .replace(/[\u201c-\u201f]/g, '"')
    .replace(/[\u00a0\u2002-\u200a\u202f\u205f\u3000]/g, " ")
}

function locate(lines: string[], pattern: string[], start: number, eof: boolean): number | null {
  if (pattern.length === 0) return start
  const from = eof ? Math.max(start, lines.length - pattern.length) : start
  for (const normalize of [
    (text: string) => text,
    (text: string) => text.trimEnd(),
    (text: string) => text.trim(),
    normalized,
  ]) {
    const matches: number[] = []
    for (let index = from; index <= lines.length - pattern.length; index++) {
      if (pattern.every((line, offset) => normalize(line) === normalize(lines[index + offset]!))) matches.push(index)
    }
    if (matches.length > 1) throw new Error("Ambiguous patch context")
    if (matches.length === 1) return matches[0]!
  }
  return null
}

function update(before: string, chunks: Chunk[], prior?: Proposal): Proposal | null {
  const source: { text: string; ending: string; added: boolean }[] = []
  const expression = /([^\r\n]*)(\r\n|\r|\n|$)/g
  let preferred = ""
  for (const match of before.matchAll(expression)) {
    if (match[0] === "") continue
    if (preferred === "" && match[2] !== "") preferred = match[2]!
    source.push({
      text: match[1]!,
      ending: match[2]!,
      added:
        prior?.inserts.some(([start, end]) => match.index! < end && match.index! + match[0].length > start) ?? false,
    })
  }
  if (preferred === "") preferred = "\n"
  const texts = source.map((line) => line.text)
  const replacements: { start: number; count: number; next: { text: string; ending: string; added: boolean }[] }[] = []
  let cursor = 0
  for (const chunk of chunks) {
    if (chunk.context !== undefined) {
      const at = locate(texts, [chunk.context], cursor, false)
      if (at === null) return null
      cursor = at + 1
    }
    let pattern = chunk.old
    let next = chunk.next
    let at = pattern.length === 0 ? texts.length : locate(texts, pattern, cursor, chunk.eof)
    if (at === null && pattern.at(-1) === "") {
      pattern = pattern.slice(0, -1)
      if (next.at(-1)?.text === "") next = next.slice(0, -1)
      at = locate(texts, pattern, cursor, chunk.eof)
    }
    if (at === null) return null
    let oldStart = 0
    let newStart = 0
    const addReplacement = (oldEnd: number, newEnd: number) => {
      if (oldStart !== oldEnd || newStart !== newEnd) {
        replacements.push({
          start: at + oldStart,
          count: oldEnd - oldStart,
          next: next.slice(newStart, newEnd).map((line) => ({ ...line, ending: preferred })),
        })
      }
    }
    for (const [oldOffset, nextOffset] of chunk.contexts) {
      if (oldOffset >= pattern.length || nextOffset >= next.length) break
      addReplacement(oldOffset, nextOffset)
      oldStart = oldOffset + 1
      newStart = nextOffset + 1
    }
    addReplacement(pattern.length, next.length)
    if (pattern.length > 0) cursor = at + pattern.length
  }
  replacements.sort((a, b) => a.start - b.start)
  const output: typeof source = []
  let consumed = 0
  for (const replacement of replacements) {
    if (replacement.start < consumed || replacement.start + replacement.count > source.length) return null
    output.push(...source.slice(consumed, replacement.start), ...replacement.next)
    consumed = replacement.start + replacement.count
  }
  output.push(...source.slice(consumed))
  let content = ""
  const inserts: Proposal["inserts"] = []
  for (const line of output) {
    const start = content.length
    content += line.text + (line.ending || preferred)
    if (line.added) {
      const previous = inserts.at(-1)
      if (previous?.[1] === start) previous[1] = content.length
      else inserts.push([start, content.length])
    }
  }
  return { content, inserts }
}

export async function reconstructCodexPatch(
  patch: string,
  cwd: string,
  grouped = false,
  readSnapshot?: (file: string) => Promise<string | null>,
): Promise<CodexPatchProposal[] | null> {
  try {
    const operations = parsePatch(patch)
    if (operations === null) return null
    const state = new Map<string, string | null>()
    const originals = new Map<string, string | null>()
    const proposals = new Map<string, Proposal>()
    const read = async (file: string): Promise<string | null> => {
      if (state.has(file)) return state.get(file)!
      let content: string | null
      try {
        if (readSnapshot !== undefined) content = await readSnapshot(file)
        else {
          const bytes = await readFile(file)
          content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        content = null
      }
      state.set(file, content)
      originals.set(file, content)
      return content
    }
    const results: CodexPatchProposal[] = []
    for (const operation of operations) {
      const sourceFile = resolve(cwd, operation.file)
      const before = await read(sourceFile)
      if (operation.kind === "add") {
        const content = operation.content
        results.push({
          file: sourceFile,
          before,
          proposal: { content, inserts: content === "" ? [] : [[0, content.length]] },
        })
        state.set(sourceFile, content)
        proposals.set(sourceFile, results.at(-1)!.proposal)
      } else if (operation.kind === "delete") {
        if (before === null) return null
        results.push({ file: sourceFile, before, proposal: { content: "", inserts: [] } })
        state.set(sourceFile, null)
        proposals.delete(sourceFile)
      } else {
        if (before === null) return null
        const proposal = update(before, operation.chunks, grouped ? proposals.get(sourceFile) : undefined)
        if (proposal === null) return null
        const file = resolve(cwd, operation.destination ?? operation.file)
        if (operation.destination !== undefined) {
          if (file === sourceFile) return null
          const destinationBefore = await read(file)
          results.push({ file, before, proposal, sourceFile, destinationBefore })
          state.set(sourceFile, null)
          proposals.delete(sourceFile)
        } else results.push({ file, before, proposal })
        state.set(file, proposal.content)
        proposals.set(file, proposal)
      }
    }
    if (grouped) {
      const snapshots = [...originals].map(([file, content]) => ({ file, content }))
      return [...proposals].map(([file, proposal]) => ({
        file,
        before: originals.get(file) ?? null,
        proposal,
        snapshots,
      }))
    }
    return results
  } catch {
    return null
  }
}
