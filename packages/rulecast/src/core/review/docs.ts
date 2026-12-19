import { readdir, readFile } from "node:fs/promises"
import path from "node:path"

import { type Heading, rangeContains, scanHeadings, sectionRanges } from "../anchors"
import type { CompiledProject } from "../compile/project"
import { citations } from "../coverage"
import { isNotFound } from "../errors"
import { git } from "../git"

/**
 * The docs `rulecast review` mines for conventions stated in prose, split into sections: where
 * conventions usually live, by name rather than by guessing from a project's folders (D66), and what
 * a config lists in `review_docs`. A section a rule already cites is covered, and the conventions doc
 * is audit's (coverage raises each uncovered section), so neither is mined.
 */

/** The agent doc, by its exact name, wherever it sits: a guide named `agents.md` is not one. */
const AGENT_DOCS = new Set(["AGENTS.md", "CLAUDE.md"])
const CONTRIBUTING = /^contributing(\.[^/]*)?\.mdx?$/i
/** A config root's README describes that project; one deeper (a test fixture's) does not. */
const README = /^readme(\.[^/]*)?\.mdx?$/i
/** Decision records, under a folder of one of these names. */
const DECISION_DIRS = new Set(["adr", "adrs", "decisions"])
const isMarkdown = (file: string) => /\.mdx?$/i.test(file)

/** Which docs are mined and which are not, every path relative to the workspace's topmost config. */
export interface DocScope {
  /** Each config's directory (`""` for the topmost): where a README is the project's. */
  roots: ReadonlySet<string>
  /** Files or folders the configs list in `review_docs`. */
  extra: ReadonlySet<string>
  /** Files or folders skipped whole: each project's conventions doc. */
  skipped: ReadonlySet<string>
  /** File → the anchors rules cite in it; null is the whole file. */
  cited: ReadonlyMap<string, readonly (string | null)[]>
}

const under = (file: string, paths: ReadonlySet<string>) =>
  [...paths].some((entry) => entry === "" || file === entry || file.startsWith(`${entry}/`))

/** Whether a path (forward slashes, relative to the topmost config) is a doc the review mines. */
export function isDoc(file: string, scope: DocScope): boolean {
  const parts = file.split("/")
  const name = parts.at(-1)!
  const folders = parts.slice(0, -1)
  // A dot-directory (.github/, .changeset/, .claude/) holds tool and agent configuration, not conventions.
  if (!isMarkdown(file) || folders.some((part) => part.startsWith("."))) return false
  if (under(file, scope.extra)) return true
  if (AGENT_DOCS.has(name) || CONTRIBUTING.test(name)) return true
  if (README.test(name)) return scope.roots.has(folders.join("/"))
  return folders.some((part) => DECISION_DIRS.has(part.toLowerCase()))
}

const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/

const toPosix = (file: string) => file.split(path.sep).join("/")

/**
 * Every config's say in what is mined, normalised to `top`: a project's references are relative to its own root, and a nested project's
 * root is not the repository's. A rule-repo reference (an absolute path in the cache) names no file
 * here and is ignored, as is anything outside `top`.
 */
export function docScope(top: string, projects: readonly CompiledProject[]): DocScope {
  const inside = (absolute: string): string | null => {
    const relative = path.relative(top, absolute)
    return relative.startsWith("..") || path.isAbsolute(relative) ? null : toPosix(relative)
  }
  const roots = new Set<string>()
  const extra = new Set<string>()
  const skipped = new Set<string>()
  const cited = new Map<string, (string | null)[]>()
  for (const project of projects) {
    const root = inside(project.root)
    if (root !== null) roots.add(root)
    for (const listed of project.config.reviewDocs) {
      const file = inside(path.resolve(project.root, listed))
      if (file !== null) extra.add(file)
    }
    if (project.config.conventions !== null) {
      const conventions = inside(path.resolve(project.root, project.config.conventions))
      if (conventions !== null) skipped.add(conventions)
    }
    for (const { spec } of citations(project)) {
      if (path.isAbsolute(spec.path)) continue
      const file = inside(path.resolve(project.root, spec.path))
      if (file !== null) cited.set(file, [...(cited.get(file) ?? []), spec.anchor])
    }
  }
  return { roots, extra, skipped, cited }
}

/** A section of a doc: its heading's own text up to the next heading of any level, or the text before the first. */
export interface DocUnit {
  /** Repository-relative, forward slashes. */
  path: string
  /** The heading path, outermost first; empty for the text before the first heading. */
  heading: string[]
  /** 1-based line where the unit starts. */
  line: number
  /** The unit's text, its heading line included. */
  text: string
}

async function listFiles(top: string): Promise<string[]> {
  const listed = await git(top, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
  if (listed.ok) return listed.stdout.split("\0").filter((file) => file !== "")
  // Outside git: every file but dot-directories and node_modules.
  const entries = await readdir(top, { recursive: true, withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => toPosix(path.relative(top, path.join(entry.parentPath, entry.name))))
    .filter((file) => !file.split("/").some((part) => part.startsWith(".") || part === "node_modules"))
}

/** YAML front matter: metadata, not prose. Blanked, so every line keeps its number. */
function withoutFrontMatter(markdown: string): string {
  const lines = markdown.split(/\r?\n/)
  if (lines[0] !== "---") return markdown
  const end = lines.indexOf("---", 1)
  if (end === -1) return markdown
  return lines.map((line, index) => (index <= end ? "" : line)).join("\n")
}

/** A doc's units, and those a citation covers: a section a rule cites, its subsections, or the whole file. */
function units(
  file: string,
  original: string,
  anchors: readonly (string | null)[],
): { kept: DocUnit[]; covered: DocUnit[] } {
  const whole = anchors.includes(null)
  const markdown = withoutFrontMatter(original)
  const lines = markdown.split(/\r?\n/)
  const headings = scanHeadings(markdown)
  const ranges = sectionRanges(markdown)
  const cited = anchors
    .flatMap((anchor) => (anchor === null ? [] : [ranges.get(anchor)]))
    .filter((range) => range !== undefined)
  const kept: DocUnit[] = []
  const covered: DocUnit[] = []
  const trail: Heading[] = []
  const push = (start: number, end: number, heading: Heading | null) => {
    const text = lines
      .slice(start - 1, end)
      .join("\n")
      .trim()
    // A heading with nothing under it says nothing (a setext heading's underline is not a body).
    const body =
      heading === null
        ? text
        : lines
            .slice(heading.line, end)
            .filter((line) => !SETEXT.test(line))
            .join("\n")
    if (body.trim() === "") return
    const own = { start, end, slug: heading?.slug ?? "" }
    const unit = { path: file, heading: trail.map(({ text: title }) => title), line: start, text }
    if (whole || cited.some((range) => rangeContains(range, own))) covered.push(unit)
    else kept.push(unit)
  }
  push(1, (headings[0]?.line ?? lines.length + 1) - 1, null)
  for (const [index, heading] of headings.entries()) {
    while (trail.length > 0 && trail.at(-1)!.level >= heading.level) trail.pop()
    trail.push(heading)
    const end = (headings[index + 1]?.line ?? lines.length + 1) - 1
    push(heading.line, end, heading)
  }
  return { kept, covered }
}

/** One doc's units, nothing skipped: where `--sources` finds a unit's text again by its hash. */
export async function docUnitsOf(top: string, file: string): Promise<DocUnit[]> {
  try {
    return units(file, await readFile(path.join(top, file), "utf8"), []).kept
  } catch (error) {
    if (isNotFound(error)) return []
    throw error
  }
}

/**
 * The doc units under `top`: its docs (`isDoc`) that git does not ignore, split into sections, less
 * what `scope` skips, and any copy of a section it covers. A file listed but gone from the disk is skipped.
 */
export async function listDocUnits(top: string, scope: DocScope): Promise<DocUnit[]> {
  const out: DocUnit[] = []
  // A cited section's copy elsewhere (a generated README mirror) states the same covered convention.
  const coveredTexts = new Set<string>()
  for (const file of (await listFiles(top)).filter((candidate) => isDoc(candidate, scope)).sort()) {
    if (under(file, scope.skipped)) continue
    let markdown: string
    try {
      markdown = await readFile(path.join(top, file), "utf8")
    } catch (error) {
      if (isNotFound(error)) continue
      throw error
    }
    const { kept, covered } = units(file, markdown, scope.cited.get(file) ?? [])
    out.push(...kept)
    for (const unit of covered) coveredTexts.add(unit.text)
  }
  return out.filter((unit) => !coveredTexts.has(unit.text))
}
