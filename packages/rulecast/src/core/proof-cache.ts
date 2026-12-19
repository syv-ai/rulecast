import { createHash } from "node:crypto"
import { readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"

import type { DetectorRule } from "./compile/rule"
import { isNotFound } from "./errors"
import type { ExampleResult } from "./examples"

/**
 * Recorded external proofs (`rulecast audit`): a proof that passed, keyed by everything it depends
 * on, so a local audit need not run every project tool again — memoized by content address, as a
 * build cache is. `--ci` never reads it. Only passing results are kept: a broken or missing tool is
 * run again until it passes, so installing it or fixing it shows at once.
 */
export const PROOFS_FILE = "proofs.json"

const VERSION = 1

interface ProofsDocument {
  v: typeof VERSION
  proofs: Record<string, ExampleResult>
}

/**
 * What a proof depends on: the check as compiled, the examples, and the content of every argument of
 * its command that is a file inside the project (`scripts/no-todo.js`). A tool on the PATH is taken
 * as it is; `--ci` is the run that does not.
 */
export async function proofKey(rule: DetectorRule, root: string): Promise<string> {
  const hash = createHash("sha256")
  hash.update(JSON.stringify([rule.detector.kind, rule.detector.config, rule.examples]))
  const config = rule.detector.config as { run?: unknown; cwd?: unknown }
  const dir = typeof config.cwd === "string" ? path.resolve(root, config.cwd) : root
  for (const argument of Array.isArray(config.run) ? config.run : []) {
    if (typeof argument !== "string" || argument.startsWith("-")) continue
    const full = path.resolve(dir, argument)
    if (path.relative(root, full).startsWith("..")) continue
    try {
      hash.update(`\0${argument}\0`)
      hash.update(await readFile(full))
    } catch {
      // Not a file in the project: a word, a flag value, a directory.
    }
  }
  return hash.digest("hex")
}

/** A result worth keeping: every example ran and passed, and there was at least one. */
export function recordable(result: ExampleResult): boolean {
  return (
    !result.skipped &&
    result.outcomes.length > 0 &&
    result.outcomes.every((outcome) => outcome.passed && outcome.error === undefined)
  )
}

export async function readProofs(stateDir: string): Promise<Map<string, ExampleResult>> {
  try {
    const document = JSON.parse(await readFile(path.join(stateDir, PROOFS_FILE), "utf8")) as ProofsDocument
    if (document.v !== VERSION) return new Map()
    return new Map(Object.entries(document.proofs))
  } catch (error) {
    // Missing or unreadable: nothing recorded, and every proof runs.
    if (isNotFound(error) || error instanceof SyntaxError) return new Map()
    throw error
  }
}

/** Replaces the recorded proofs, through a temporary file so a reader never sees half of them. */
export async function writeProofs(stateDir: string, proofs: ReadonlyMap<string, ExampleResult>): Promise<void> {
  const document: ProofsDocument = { v: VERSION, proofs: Object.fromEntries(proofs) }
  const file = path.join(stateDir, PROOFS_FILE)
  await writeFile(`${file}.tmp`, JSON.stringify(document))
  await rename(`${file}.tmp`, file)
}
