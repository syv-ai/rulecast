import path from "node:path"
import { parseArgs } from "node:util"

import { AUDIT_SCHEMA_VERSION } from "../adapters/cli/contract"
import { type AuditInput, type AuditReport, audit } from "../core/audit"
import { LAYERS } from "../core/compile/layer"
import { type CompiledProject, compile, diagnosticText } from "../core/compile/project"
import { CONFIG_FILE } from "../core/config/load"
import { createReferenceResolver } from "../core/delivery/resolve"
import { detectionFor } from "../core/detection/context"
import type { DetectorRegistry } from "../core/detection/registry"
import { UsageError } from "../core/errors"
import { cacheHome, type Env, ensureProjectState } from "../core/home"
import { configRootsBelow, dedupe } from "../core/projects"
import { fetchingRepos } from "../core/repos/provider"
import type { CliIo } from "./main"
import { hasProject } from "./project"

const PROOF_TEXT: Record<AuditReport["rules"][number]["proof"], string> = {
  proven: "proven",
  unproven: "unproven: needs a bad and a good example",
  broken: "broken",
  skipped: "skipped (llm; --yes runs it, at a cost per example)",
  "n/a": "nothing to run",
  off: "off (enabled: false)",
}

/** One config's audit, with where it is: `.` for the one audit was run from. */
export interface AuditedProject extends AuditReport {
  root: string
}

/** What `rulecast audit --format json` prints: every config at or below the directory, audited on its own. */
export interface AuditRun {
  schemaVersion: number
  projects: AuditedProject[]
  /** Exit 0 exactly when true: every project passed. */
  passed: boolean
}

/** The rule table by layer, in ladder order, then the conventions nothing accounts for. */
function terminal(report: AuditReport): string {
  const out: string[] = []
  const width = Math.max(24, ...report.rules.map((rule) => rule.id.length + 2))
  for (const layer of LAYERS) {
    const rules = report.rules.filter((rule) => rule.layer === layer)
    if (rules.length === 0) continue
    out.push(layer)
    for (const rule of rules) {
      const recorded = rule.recorded ? " (recorded; --ci reruns it)" : ""
      out.push(`  ${rule.id.padEnd(width)}${PROOF_TEXT[rule.proof]}${recorded}`)
      out.push(...rule.failures.map((failure) => `      ${failure}`))
    }
    out.push("")
  }
  if (report.uncompiled.length > 0) {
    out.push("Not compiled (rulecast validate shows why):", ...report.uncompiled.map((text) => `  ${text}`), "")
  }

  const { coverage } = report
  const uncovered = coverage.sections.filter((section) => section.state === "uncovered")
  const candidates = coverage.sections.filter((section) => section.state === "candidate")
  if (coverage.state === "none") out.push("Conventions: no conventions doc configured", "")
  else if (coverage.state === "missing") out.push(`Conventions: ${coverage.path} does not exist`, "")
  else if (coverage.state === "inherited") {
    out.push(`Conventions: named by ${coverage.declaredBy}, which audits them against its own rules`, "")
  } else {
    const byCandidates = candidates.length === 0 ? "" : `, ${candidates.length} by a candidate only`
    out.push(
      `Conventions: ${coverage.sections.length - uncovered.length - candidates.length} of ${coverage.sections.length} sections covered${byCandidates}`,
    )
    out.push(
      ...candidates.map(
        (section) =>
          `  candidate only: ${section.file}#${section.slug}  ${section.title} (${section.coveredBy.join(", ")})`,
      ),
      ...uncovered.map((section) => `  not covered: ${section.file}#${section.slug}  ${section.title}`),
      "",
    )
  }

  const counts = new Map<string, number>()
  for (const rule of report.rules) counts.set(rule.proof, (counts.get(rule.proof) ?? 0) + 1)
  const parts = [...counts].map(([proof, count]) => `${count} ${proof}`)
  const total = `${report.rules.length} ${report.rules.length === 1 ? "rule" : "rules"}`
  out.push(`${total}${parts.length > 0 ? `: ${parts.join(", ")}` : ""}${report.passed ? "" : " — failed"}`)
  return `${out.join("\n")}\n`
}

/** Each project's table, under its path when there is more than one. */
function terminalRun(run: AuditRun): string {
  if (run.projects.length === 1) return terminal(run.projects[0]!)
  return run.projects.map((project) => `== ${project.root}\n\n${terminal(project)}`).join("\n")
}

/**
 * The configs audit covers. Every config applies on its own (a monorepo's package configs too), so
 * each is audited: the nearest one (`root`) and every one below `cwd`, as `rulecast run` reaches them.
 */
export async function auditedRoots(root: string, cwd: string): Promise<string[]> {
  return dedupe([root, ...(await configRootsBelow(cwd))])
}

/** One config, compiled and audited; a config that does not load is an error. */
export async function auditProject(
  dir: string,
  registry: DetectorRegistry,
  env: Env,
  flags: Pick<AuditInput, "metered" | "fresh" | "strict">,
): Promise<{ project: CompiledProject; report: AuditReport }> {
  const project = await compile({ root: dir, registry, repos: fetchingRepos(cacheHome(env)) })
  const fatal = project.diagnostics.find((diagnostic) => diagnostic.fatal === true)
  if (fatal !== undefined) throw new Error(`${diagnosticText(fatal)} (run ${fatal.hint ?? "rulecast validate"})`)
  const stateDir = ensureProjectState(cacheHome(env), dir)
  const report = await audit({
    project,
    registry,
    detection: detectionFor(project, registry, stateDir, createReferenceResolver(dir)),
    stateDir,
    timeoutMs: project.config.timeouts.verifyMs,
    ...flags,
  })
  return { project, report }
}

/**
 * `rulecast audit [--ci] [--strict] [--yes] [--format terminal|json]`: every rule's layer and proof,
 * and the conventions nothing covers. Exit 1 on a broken proof or a rule that did not compile, and
 * with --strict on an unproven rule or a section no delivering rule covers;
 * 2 when it cannot run.
 */
export async function auditCommand(
  root: string,
  args: string[],
  registry: DetectorRegistry,
  io: CliIo,
): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      ci: { type: "boolean", default: false },
      strict: { type: "boolean", default: false },
      yes: { type: "boolean", default: false },
      format: { type: "string", default: "terminal" },
    },
  })
  if (positionals.length > 0) throw new UsageError(`unexpected arguments: ${positionals.join(" ")}`)
  if (values.format !== "terminal" && values.format !== "json") {
    throw new UsageError(`unknown format "${values.format}" (use terminal or json)`)
  }
  if (!hasProject(root)) throw new Error(`no ${CONFIG_FILE} in ${io.cwd} or its parents`)
  const projects: AuditedProject[] = []
  for (const dir of await auditedRoots(root, io.cwd)) {
    const { report } = await auditProject(dir, registry, io.env, {
      metered: values.yes,
      fresh: values.ci,
      strict: values.strict,
    })
    projects.push({ root: path.relative(root, dir).split(path.sep).join("/") || ".", ...report })
  }
  const run: AuditRun = {
    schemaVersion: AUDIT_SCHEMA_VERSION,
    projects,
    passed: projects.every((project) => project.passed),
  }
  io.stdout(values.format === "json" ? `${JSON.stringify(run, null, 2)}\n` : terminalRun(run))
  return run.passed ? 0 : 1
}
