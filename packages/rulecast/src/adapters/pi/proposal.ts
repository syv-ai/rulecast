import type { Proposal } from "../../core/detection/proposal"

type Part = { text: string; added: boolean }
type Replacement = { start: number; end: number; parts: Part[] }

const lf = (text: string) => text.replace(/\r\n?/g, "\n")
const fuzzy = (text: string) =>
  text
    .normalize("NFKC")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/[\u2018-\u201b]/g, "'")
    .replace(/[\u201c-\u201f]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u00a0\u2002-\u200a\u202f\u205f\u3000]/g, " ")

function editsOf(input: unknown): { oldText: string; newText: string }[] | null {
  if (!input || typeof input !== "object") return null
  const value = input as Record<string, unknown>
  let edits = value.edits
  if (typeof edits === "string") {
    try {
      edits = JSON.parse(edits)
    } catch {
      return null
    }
  }
  if (edits && typeof edits === "object" && !Array.isArray(edits)) edits = [edits]
  if (typeof value.oldText === "string" && typeof value.newText === "string") {
    edits = [...(Array.isArray(edits) ? edits : []), { oldText: value.oldText, newText: value.newText }]
  }
  if (!Array.isArray(edits) || edits.length === 0) return null
  if (!edits.every((edit) => edit && typeof edit.oldText === "string" && typeof edit.newText === "string")) return null
  return edits.map((edit) => ({ oldText: lf(edit.oldText), newText: lf(edit.newText) }))
}

function spliceParts(text: string, replacements: Replacement[], start = 0, end = text.length): Part[] {
  const parts: Part[] = []
  let position = start
  for (const replacement of replacements) {
    parts.push({ text: text.slice(position, replacement.start), added: false }, ...replacement.parts)
    position = replacement.end
  }
  parts.push({ text: text.slice(position, end), added: false })
  return parts
}

export function reconstructPiEdit(before: string, input: unknown): Proposal | null {
  const edits = editsOf(input)
  if (edits === null || edits.some((edit) => edit.oldText === "")) return null
  const bom = before.startsWith("\ufeff") ? "\ufeff" : ""
  const original = before.slice(bom.length)
  const normalized = lf(original)
  const useFuzzy = edits.some(
    (edit) => !normalized.includes(edit.oldText) && fuzzy(normalized).includes(fuzzy(edit.oldText)),
  )
  const base = useFuzzy ? fuzzy(normalized) : normalized
  let replacements: Replacement[] = []
  for (const edit of edits) {
    const pattern = base.includes(edit.oldText) ? edit.oldText : fuzzy(edit.oldText)
    const start = base.indexOf(pattern)
    const uniquePattern = fuzzy(edit.oldText)
    if (start < 0 || !uniquePattern || fuzzy(base).split(uniquePattern).length - 1 > 1) return null
    replacements.push({ start, end: start + pattern.length, parts: [{ text: edit.newText, added: true }] })
  }
  replacements.sort((a, b) => a.start - b.start)
  if (replacements.some((item, index) => index > 0 && replacements[index - 1]!.end > item.start)) return null
  if (useFuzzy) {
    const spans = (text: string) => {
      let offset = 0
      return (text.match(/[^\n]*\n|[^\n]+/g) ?? []).map((line) => {
        const span = { start: offset, end: offset + line.length }
        offset = span.end
        return span
      })
    }
    const baseLines = spans(base)
    const originalLines = spans(normalized)
    if (baseLines.length !== originalLines.length) return null
    const groups: { start: number; end: number; replacements: Replacement[] }[] = []
    for (const replacement of replacements) {
      const start = baseLines.findIndex((line) => replacement.start >= line.start && replacement.start < line.end)
      const end = baseLines.findIndex((line, index) => index >= start && line.end >= replacement.end) + 1
      if (start < 0 || end === 0) return null
      const previous = groups.at(-1)
      if (previous && start < previous.end) {
        previous.end = Math.max(previous.end, end)
        previous.replacements.push(replacement)
      } else groups.push({ start, end, replacements: [replacement] })
    }
    replacements = groups.map((group) => ({
      start: originalLines[group.start]!.start,
      end: originalLines[group.end - 1]!.end,
      parts: spliceParts(base, group.replacements, baseLines[group.start]!.start, baseLines[group.end - 1]!.end),
    }))
  }
  const offsets = [0]
  for (let index = 0; index < original.length; index++) {
    if (original[index] === "\r" && original[index + 1] === "\n") index++
    offsets.push(index + 1)
  }
  let content = bom
  const inserts: Proposal["inserts"] = []
  const append = (text: string, added: boolean) => {
    if (!text) return
    if (content.endsWith("\r") && text.startsWith("\n")) content += "\n"
    const start = content.length
    content += text
    if (added) inserts.push([start, content.length])
  }
  let position = 0
  for (const replacement of replacements) {
    const start = offsets[replacement.start]!
    const end = offsets[replacement.end]!
    append(original.slice(position, start), false)
    let feed = original.indexOf("\n", start)
    if (feed < 0) feed = original.lastIndexOf("\n", start)
    const ending = feed < 0 ? (original.includes("\r") ? "\r" : "\n") : original[feed - 1] === "\r" ? "\r\n" : "\n"
    for (const part of replacement.parts) append(part.text.replaceAll("\n", ending), part.added)
    position = end
  }
  append(original.slice(position), false)
  return content === before ? null : { content, inserts }
}
