import { randomBytes } from "node:crypto"
import { chmod, lstat, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"

import type { CompiledProject } from "../core/compile/project"
import { type DetectorRule, isDetectorRule } from "../core/compile/rule"
import { createReferenceResolver } from "../core/delivery/resolve"
import { detectionFor } from "../core/detection/context"
import { readSourceFile } from "../core/detection/per-rule"
import type { DetectorRegistry } from "../core/detection/registry"
import { delivers, selectDetectorRules } from "../core/detection/select"
import { errorMessage } from "../core/errors"
import { runExamples } from "../core/examples"
import { unifiedDiff } from "../core/fix/diff"
import { type FixSite, fixPasses, MAX_PASSES } from "../core/fix/passes"
import { cacheHome, ensureProjectState } from "../core/home"
import { displayPath } from "../core/projects"
import type { Delivery } from "../core/types"
import type { CliIo } from "./main"
import {
  candidateUsage,
  checkRun,
  compileRun,
  exitCodeForChecks,
  formatRun,
  parseRunArgs,
  type RunArgs,
  routeRun,
  type SelectedFiles,
} from "./run"
import { UsageError } from "./usage"

interface FixArgs {
  run: RunArgs
  dryRun: boolean
}

/**
 * `run`'s flags, less the ones that cannot mean anything for a command that writes the working
 * tree, plus `--dry-run`. A selection flag is required: the default `run` selection is the staged
 * files, read from the index, and writing a fix to the working tree behind a partly staged file
 * would leave the index and the tree saying different things.
 */
export function parseFixArgs(args: string[]): FixArgs {
  const dryRun = args.includes("--dry-run")
  const run = parseRunArgs(args.filter((arg) => arg !== "--dry-run"))
  if (run.format !== "terminal" && run.format !== "json") {
    throw new UsageError(`fix prints terminal or json, not ${run.format}`)
  }
  if (run.toRef !== null) throw new UsageError("--to-ref does not apply to fix: fixes are written to the working tree")
  if (run.session !== null) throw new UsageError("--session does not apply to fix")
  if (run.summary) throw new UsageError("--summary does not apply to fix")
  if (run.quiet) throw new UsageError("--quiet does not apply to fix")
  if (run.records !== null) throw new UsageError("--records does not apply to fix")
  if (run.ref !== null) throw new UsageError("--ref only applies to try-repo")
  if (run.leading.length > 1) throw new UsageError(`unexpected arguments: ${run.leading.slice(1).join(" ")}`)
  if (run.files === null && !run.allFiles && run.fromRef === null) {
    throw new UsageError("fix needs --files, --all-files or --from-ref: it writes to the working tree, not the index")
  }
  return { run, dryRun }
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`

/** "fixed 37 findings in 12 files (python/logger-not-print ×30, react/x ×7)". */
function summaryLine(fixed: readonly FixSite[], files: number, dryRun: boolean): string {
  if (fixed.length === 0) return dryRun ? "nothing to fix" : "nothing fixed"
  const byRule = new Map<string, number>()
  for (const site of fixed) byRule.set(site.rule, (byRule.get(site.rule) ?? 0) + 1)
  const rules = [...byRule]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([rule, count]) => `${rule} ×${count}`)
  return `${dryRun ? "would fix" : "fixed"} ${plural(fixed.length, "finding")} in ${plural(files, "file")} (${rules.join(", ")})`
}

/** A file `inspect` found writable: where it is and which file it was. */
interface Writable {
  target: string
  dev: number
  ino: number
  mode: number
}

/**
 * Why a file a fix changed must not be written, or where to write it. A symlink is not written
 * through, even to a file inside the project: the file it names is not the one git tracks under this
 * path, and it may be outside the project, where nothing would show the change. Nor is a file with a
 * symlinked directory anywhere in its path, inside the project or out. A file that is not UTF-8 was
 * mangled by reading it as text, so its fix is no fix. Asked under --dry-run too, so the diff shows
 * only what a real run would write.
 */
async function inspect(root: string, file: string, before: string): Promise<string | Writable> {
  const absolute = path.join(root, file)
  const stats = await lstat(absolute)
  if (stats.isSymbolicLink()) return "a symlink"
  const realRoot = await realpath(root)
  const target = await realpath(absolute)
  if (path.relative(realRoot, target).split(path.sep)[0] === "..") return "outside the project"
  if (target !== path.join(realRoot, file)) return "a symlink in its path"
  const bytes = await readFile(target)
  if (!Buffer.from(bytes.toString("utf8"), "utf8").equals(bytes)) return "not UTF-8"
  if (!Buffer.from(before, "utf8").equals(bytes)) return "changed while fixing"
  return { target, dev: stats.dev, ino: stats.ino, mode: stats.mode }
}

/** Whether `target` is still the regular, unlinked file `inspect` read, with the text it read. */
async function unchanged(root: string, file: string, checked: Writable, before: string): Promise<boolean> {
  const again = await inspect(root, file, before)
  return (
    typeof again !== "string" &&
    again.target === checked.target &&
    again.dev === checked.dev &&
    again.ino === checked.ino
  )
}

/** Why a file a fix changed must not be written, or null (`inspect`). */
async function unwritable(root: string, file: string, before: string): Promise<string | null> {
  const problem = await inspect(root, file, before)
  return typeof problem === "string" ? problem : null
}

/**
 * Replaces the file's content through a temporary file and a rename, so a reader never sees half of
 * it, keeping its mode. The temporary file is created afresh (never opened through anything already
 * at its name), and the file is checked again just before the rename: one that changed or was
 * swapped meanwhile is left alone. The rename gives the path a new inode: another hard link to the
 * file keeps the old content. Null when it was written; otherwise why it was not, and it is left
 * alone. A failure to write throws, with the file as it was.
 */
export async function writeFixed(root: string, file: string, before: string, after: string): Promise<string | null> {
  const checked = await inspect(root, file, before)
  if (typeof checked === "string") return `${file}: ${checked}; left unchanged`
  const temporary = `${checked.target}.rulecast-fix-${randomBytes(8).toString("hex")}`
  let renamed = false
  try {
    await writeFile(temporary, after, { flag: "wx", mode: 0o600 })
    await chmod(temporary, checked.mode & 0o7777)
    if (!(await unchanged(root, file, checked, before))) return `${file}: changed while fixing; left unchanged`
    await rename(temporary, checked.target)
    renamed = true
  } finally {
    if (!renamed) await rm(temporary, { force: true })
  }
  return null
}

/** Why a named rule cannot be fixed: the compile warning that dropped its fix, or that it has none. */
function notFixable(rule: string, warnings: readonly string[]): string {
  return warnings.length > 0 ? `${rule}: ${warnings.join("; ")}` : `${rule} has no fix`
}

/**
 * `rulecast fix [RULE_ID] (--files F... | --all-files | --from-ref A) [--dry-run]`: apply the fixes
 * of `regex` and `ast-grep` rules, then check the files as `rulecast run` would.
 *
 * Only this command applies a fix. Hooks never do: rulecast never rewrites an agent's file behind
 * its back (detectors/hook/modified.ts). Nothing on the hook path imports core/fix/, and no
 * `PipelineOptions` key asks a detector for one (test/commands/fix-hooks.test.ts).
 *
 * Every finding of a fixable rule in the selected files is fixed, pre-existing ones too: a verified
 * deterministic fix is how a backlog is burned down. `--from-ref` narrows it to the changed files.
 * A rule's fix is first run over its own `bad` examples, and a rule whose good or bad examples fail
 * is skipped.
 *
 * Every project above a selected file fixes it, one project after another, so each reads the files as
 * the one before left them; then every project checks, so each exit code sees every project's edits.
 *
 * The exit code is `run`'s, from a check after writing. Under `--dry-run` nothing is written, so the
 * code is an estimate: the check of the files as they are, less the findings the fixes would remove.
 */
export async function fixCommand(root: string, args: string[], registry: DetectorRegistry, io: CliIo): Promise<number> {
  const { run, dryRun } = parseFixArgs(args)
  const ruleId = run.leading[0] ?? null
  const { projects, displayFrom } = await compileRun(
    await routeRun(root, io.cwd, run, cacheHome(io.env)),
    ruleId,
    run,
    registry,
    io,
  )
  const named = projects.flatMap(({ project }) => project.rules).filter((rule) => rule.id === ruleId)
  if (ruleId !== null && named.length > 0 && !named.some(delivers)) throw candidateUsage(ruleId)
  if (ruleId !== null && !named.some((rule) => rule.fixable && delivers(rule))) {
    const warnings = projects[0]!.project.diagnostics
      .filter((diagnostic) => diagnostic.rule === ruleId && diagnostic.level === "warning")
      .map((diagnostic) => diagnostic.message)
    throw new UsageError(notFixable(ruleId, warnings))
  }

  const fixes: ProjectFix[] = []
  for (const { project, selected } of projects) {
    fixes.push(
      await fixProject(project, ruleId, selected, registry, io, dryRun, displayPath(project.root, displayFrom)),
    )
  }
  const checks = await Promise.all(
    projects.map(async ({ project, selected }, index) => {
      const fix = fixes[index]!
      const input = {
        project,
        ruleId,
        run,
        registry,
        io,
        committedBaseline: true,
        ...(displayFrom === undefined ? {} : { displayFrom }),
      }
      const check = await checkRun(input, selected)
      let delivery: Delivery = check.result.delivery
      if (dryRun) {
        // Nothing was written, so the check saw the files unfixed: leave out what the fixes would remove.
        const removed = new Set(fix.fixed.map((site) => site.id))
        delivery = {
          ...delivery,
          findings: delivery.findings.filter((finding) => !removed.has(finding.id)),
          ...(delivery.preexisting === undefined
            ? {}
            : { preexisting: delivery.preexisting.filter((finding) => !removed.has(finding.id)) }),
        }
      }
      delivery = { ...delivery, warnings: [...fix.warnings, ...delivery.warnings] }
      return { project, check, delivery }
    }),
  )

  const fixed = fixes.flatMap((fix) => fix.fixed.map(fix.shownSite))
  const changed = fixes.flatMap((fix) => fix.changed.map(fix.shown))
  const unresolved = fixes.flatMap((fix) => fix.unresolved.map(fix.shownSite))
  const diff = fixes.map((fix) => fix.diff).join("")
  if (run.format === "json") {
    const extra = { dryRun, fixed, changedFiles: changed, unresolved, ...(dryRun ? { diff } : {}) }
    io.stdout(`${await formatRun(run, checks, displayFrom, extra)}\n`)
  } else {
    const out: string[] = []
    if (diff !== "") out.push(diff)
    out.push(summaryLine(fixed, changed.length, dryRun))
    for (const site of unresolved) {
      out.push(
        `  unresolved: ${site.file}:${site.line}  ${site.rule}  its fix did not remove the finding, so it was not applied`,
      )
    }
    out.push("", await formatRun(run, checks, displayFrom))
    io.stdout(`${out.join("\n")}\n`)
  }
  return exitCodeForChecks(checks)
}

/** What one project's fixes did, root-relative; `shown` and `shownSite` give the paths as printed. */
interface ProjectFix {
  warnings: string[]
  fixed: FixSite[]
  changed: string[]
  unresolved: FixSite[]
  /** Under --dry-run, the changes as a diff with printed paths; otherwise empty. */
  diff: string
  shown: (file: string) => string
  shownSite: (site: FixSite) => FixSite
}

/** Applies one project's fixes to its selected files (under --dry-run, works them out only). */
async function fixProject(
  project: CompiledProject,
  ruleId: string | null,
  selected: SelectedFiles,
  registry: DetectorRegistry,
  io: CliIo,
  dryRun: boolean,
  shown: (file: string) => string,
): Promise<ProjectFix> {
  const root = project.root
  const stateDir = ensureProjectState(cacheHome(io.env), root)
  const detection = detectionFor(project, registry, stateDir, createReferenceResolver(root))
  const timeoutMs = project.config.timeouts.verifyMs
  const warnings: string[] = []

  // A fix is applied to code nobody reviews line by line, so it is proven on the rule's own
  // examples first, every time: `rulecast test` may not have been run since the rule last changed.
  const usable: DetectorRule[] = []
  const fixing = project.rules
    .filter(isDetectorRule)
    .filter((rule) => rule.enabled && delivers(rule) && rule.fixable && (ruleId === null || rule.id === ruleId))
  for (const rule of fixing) {
    const examples = await runExamples({ detection, rule, timeoutMs })
    // The good and bad examples, and the fix check on each bad one: a `baseline` example tests the
    // rule's sense of new against pre-existing, which says nothing about what the fix writes.
    const failed = examples.outcomes
      .filter((outcome) => outcome.kind !== "baseline" && !outcome.passed)
      .map(({ kind, index }) => `${kind}[${index}]`)
    if (failed.length === 0) usable.push(rule)
    else
      warnings.push(
        `the fix for ${rule.id} fails its examples (${failed.join(", ")}), so it was not applied (run rulecast test ${rule.id})`,
      )
  }

  // The rules `run` would check on these files: a fix applies to what the check after it reports.
  const selections = selectDetectorRules(usable, "verify", selected.files, new Set())
  const contents = new Map<string, string>()
  for (const file of new Set(selections.flatMap((selection) => selection.files))) {
    const text = await readSourceFile(root, file)
    if (text !== null) contents.set(file, text)
  }
  const passes = await fixPasses({ detection, selections, contents, timeoutMs })
  for (const error of passes.errors) warnings.push(`fixes not applied: ${error}`)
  for (const file of passes.unsettled) {
    warnings.push(
      `fixes were still pending after ${MAX_PASSES} passes, so ${shown(file)} was left unchanged: two rules' fixes undo each other`,
    )
  }
  for (const file of passes.unfinished) {
    warnings.push(
      `fixes were still pending in ${shown(file)} after ${MAX_PASSES} passes: not finished; run rulecast fix again`,
    )
  }
  for (const site of passes.uncovered) {
    warnings.push(
      `a fix would move the rulecast-ignore for ${site.rule} away from ${shown(site.file)}:${site.line}, so ${shown(site.file)} was left unchanged`,
    )
  }

  // Each file on its own: one that cannot be written is reported and left, and the rest go ahead.
  const skipped = new Set<string>()
  for (const file of passes.changed) {
    const before = contents.get(file)!
    let problem: string | null
    try {
      if (dryRun) {
        const why = await unwritable(root, file, before)
        problem = why === null ? null : `${file}: ${why}; left unchanged`
      } else {
        problem = await writeFixed(root, file, before, passes.contents.get(file)!)
      }
    } catch (error) {
      problem = `${file}: could not ${dryRun ? "check" : "write"} it (${errorMessage(error)}); left unchanged`
    }
    if (problem !== null) {
      // writeFixed names the file root-relative: it is shown from where fix was started.
      warnings.push(problem.startsWith(`${file}: `) ? `${shown(file)}${problem.slice(file.length)}` : problem)
      skipped.add(file)
    }
  }
  const changed = passes.changed.filter((file) => !skipped.has(file))
  const diff = dryRun
    ? changed.map((file) => unifiedDiff(shown(file), contents.get(file)!, passes.contents.get(file)!)).join("")
    : ""
  return {
    warnings,
    fixed: passes.fixed.filter((site) => !skipped.has(site.file)),
    changed,
    unresolved: passes.unresolved,
    diff,
    shown,
    shownSite: (site) => ({ ...site, file: shown(site.file) }),
  }
}
