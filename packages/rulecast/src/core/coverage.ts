import { readdir, readFile, stat } from "node:fs/promises"
import path from "node:path"

import { rangeContains, scanHeadings, sectionRanges } from "./anchors"
import type { CompiledProject } from "./compile/project"
import { conventionsFor } from "./config/conventions"
import { isNotFound } from "./errors"
import { parseReference, type ReferenceSpec } from "./references"

/**
 * Which sections of a config's conventions doc a rule or a `not_checked` entry accounts for: a
 * traceability matrix from each written convention to what enforces it. The one owner of that
 * question, for `rulecast audit`.
 */
export interface Coverage {
  /**
   * `own`: this config names its conventions. `inherited`: an ancestor config does, and audits them
   * against its own rules, since every config applies on its own. `missing`: this config names a
   * file or folder that does not exist. `none`: no config names any.
   */
  state: "none" | "inherited" | "own" | "missing"
  /** What this config's `conventions` names, relative to it; null when it names none. */
  path: string | null
  /** For `inherited`: the config that names them, relative to the repository top. */
  declaredBy: string | null
  sections: CoveredSection[]
}

export interface CoveredSection {
  /** Relative to the config's directory. */
  file: string
  slug: string
  title: string
  /** Rule ids, and `not_checked` for an entry; empty when nothing accounts for the section. */
  coveredBy: string[]
}

/** Where a conventions folder keeps what was declined (agents/CONVENTIONS.md): a record, not a convention. */
const DECLINED = "declined.md"

const NOT_CHECKED = "not_checked"

const isMarkdown = (file: string) => /\.mdx?$/.test(file)

/**
 * The markdown files a `conventions` value names: the file, or each one in the folder and below.
 * Null when it names nothing that exists.
 */
async function conventionFiles(root: string, conventions: string): Promise<string[] | null> {
  const full = path.resolve(root, conventions)
  let info: Awaited<ReturnType<typeof stat>>
  try {
    info = await stat(full)
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
  if (!info.isDirectory()) return [path.relative(root, full).split(path.sep).join("/")]
  const entries = await readdir(full, { recursive: true, withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile() && isMarkdown(entry.name) && entry.name !== DECLINED)
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort()
}

/**
 * Each citation of a project file, with who makes it. Rule-repo citations name no project section,
 * and a disabled rule enforces nothing, so it covers nothing.
 */
function citations(project: CompiledProject): { spec: ReferenceSpec; by: string }[] {
  const out: { spec: ReferenceSpec; by: string }[] = []
  for (const rule of project.rules) {
    if (!rule.enabled) continue
    const specs = [...rule.context, ...[...rule.contextByRule.values()].flat()]
    for (const spec of specs) if (!path.isAbsolute(spec.path)) out.push({ spec, by: rule.id })
  }
  for (const entry of project.config.notChecked) {
    try {
      out.push({ spec: parseReference(entry.context, "inject", { dir: project.root, label: null }), by: NOT_CHECKED })
    } catch {
      // A malformed entry is a compile warning already; it accounts for nothing.
    }
  }
  return out
}

export async function coverage(project: CompiledProject): Promise<Coverage> {
  const root = project.root
  const conventions = project.config.conventions
  if (conventions === null) {
    const inherited = await conventionsFor(root)
    return inherited === null
      ? { state: "none", path: null, declaredBy: null, sections: [] }
      : { state: "inherited", path: null, declaredBy: inherited.from, sections: [] }
  }
  const files = await conventionFiles(root, conventions)
  if (files === null) return { state: "missing", path: conventions, declaredBy: null, sections: [] }

  const cited = citations(project)
  const sections: CoveredSection[] = []
  for (const file of files) {
    const markdown = await readFile(path.join(root, file), "utf8")
    const ranges = sectionRanges(markdown)
    const inFile = cited.filter(({ spec }) => spec.path === file)
    for (const heading of scanHeadings(markdown)) {
      const section = ranges.get(heading.slug)
      const coveredBy = inFile
        .filter(({ spec }) => {
          // A citation of the whole file covers each of its sections.
          if (spec.anchor === null) return true
          const target = ranges.get(spec.anchor)
          return spec.anchor === heading.slug || rangeContains(target, section) || rangeContains(section, target)
        })
        .map(({ by }) => by)
      sections.push({ file, slug: heading.slug, title: heading.text, coveredBy: [...new Set(coveredBy)] })
    }
  }
  return { state: "own", path: conventions, declaredBy: null, sections }
}
