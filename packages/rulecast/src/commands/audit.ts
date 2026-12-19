import { parseArgs } from "node:util"

import { type AuditReport, audit } from "../core/audit"
import { LAYERS } from "../core/compile/layer"
import { compile, diagnosticText } from "../core/compile/project"
import { CONFIG_FILE } from "../core/config/load"
import { createReferenceResolver } from "../core/delivery/resolve"
import { detectionFor } from "../core/detection/context"
import type { DetectorRegistry } from "../core/detection/registry"
import { cacheHome, ensureProjectState } from "../core/home"
import { fetchingRepos } from "../core/repos/provider"
import type { CliIo } from "./main"
import { hasProject } from "./project"
import { UsageError } from "./usage"

const PROOF_TEXT: Record<AuditReport["rules"][number]["proof"], string> = {
  proven: "proven",
  unproven: "unproven: needs a bad and a good example",
  broken: "broken",
  skipped: "skipped (llm; --yes runs it, at a cost per example)",
  "n/a": "nothing to run",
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
  const uncovered = coverage.sections.filter((section) => section.coveredBy.length === 0)
  if (coverage.state === "none") out.push("Conventions: no conventions doc configured", "")
  else if (coverage.state === "inherited") {
    out.push(`Conventions: named by ${coverage.declaredBy}, which audits them against its own rules`, "")
  } else {
    out.push(
      `Conventions: ${coverage.sections.length - uncovered.length} of ${coverage.sections.length} sections covered`,
    )
    out.push(...uncovered.map((section) => `  not covered: ${section.file}#${section.slug}  ${section.title}`), "")
  }

  const counts = new Map<string, number>()
  for (const rule of report.rules) counts.set(rule.proof, (counts.get(rule.proof) ?? 0) + 1)
  const parts = [...counts].map(([proof, count]) => `${count} ${proof}`)
  const total = `${report.rules.length} ${report.rules.length === 1 ? "rule" : "rules"}`
  out.push(`${total}${parts.length > 0 ? `: ${parts.join(", ")}` : ""}${report.passed ? "" : " — failed"}`)
  return `${out.join("\n")}\n`
}

/**
 * `rulecast audit [--ci] [--strict] [--yes] [--format terminal|json]`: every rule's layer and proof,
 * and the conventions nothing covers. Exit 1 on a broken proof or a rule that did not compile, and
 * with --strict on an unproven rule or an uncovered section; 2 when it cannot run.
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
  const project = await compile({ root, registry, repos: fetchingRepos(cacheHome(io.env)) })
  const fatal = project.diagnostics.find((diagnostic) => diagnostic.fatal === true)
  if (fatal !== undefined) throw new Error(`${diagnosticText(fatal)} (run ${fatal.hint ?? "rulecast validate"})`)

  const stateDir = ensureProjectState(cacheHome(io.env), root)
  const report = await audit({
    project,
    registry,
    detection: detectionFor(project, registry, stateDir, createReferenceResolver(root)),
    stateDir,
    timeoutMs: project.config.timeouts.verifyMs,
    metered: values.yes,
    fresh: values.ci,
    strict: values.strict,
  })
  io.stdout(values.format === "json" ? `${JSON.stringify(report, null, 2)}\n` : terminal(report))
  return report.passed ? 0 : 1
}
