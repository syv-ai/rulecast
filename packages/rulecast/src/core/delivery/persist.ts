import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"

import type { Delivery } from "../types"
import { renderAgentText } from "./render-agent"

/**
 * Where files an agent is told to read are put: `<root>/.rulecast/`, inside the project.
 *
 * Measured with Claude Code 2.1.296 (plan 10, Task 11): in default permission mode a Read of
 * anything under `~/.cache/rulecast` is blocked until the user grants it, so a pointer to the cache
 * is a pointer the agent cannot follow. The directory ignores itself — its own `.gitignore` holds
 * `*` — so no project's ignore file needs editing. The exceptions are meant to be committed:
 * `baseline.json`, the committed baseline (core/baseline/committed.ts); `review.jsonl`, the review
 * log; and `.gitattributes`, which merges that log.
 */
export const AGENT_DIR = ".rulecast"

/** How a file rulecast wrote begins. */
const HEADER = "# Written by rulecast"

/**
 * What earlier versions of rulecast wrote, before the committed baseline and before the review log:
 * the texts it migrates, so an edited copy is left alone.
 */
const OLD_AGENT_DIR_IGNORES = new Set([
  `${HEADER}: files its hooks point an agent at.\n*\n`,
  `${HEADER}: files its hooks point an agent at, and the committed baseline.\n*\n!baseline.json\n`,
])

/** The files under `.rulecast/` that are committed; everything else there is ignored. */
export const COMMITTED_FILES = ["baseline.json", "review.jsonl", ".gitattributes"] as const

/** Ignores everything but the committed files. */
export const AGENT_DIR_IGNORE = `${HEADER}: files its hooks point an agent at, and the committed files.\n*\n${COMMITTED_FILES.map((file) => `!${file}\n`).join("")}`

/**
 * The review log is append-only, so git's built-in union driver merges two branches' appends by
 * keeping both sides' lines: the file is a grow-only set (G-Set), and no review conflicts.
 */
export const AGENT_DIR_ATTRIBUTES = `${HEADER}: two branches' review events merge by keeping both.\nreview.jsonl merge=union\n`

/**
 * `<root>/.rulecast`, created with its self-ignoring `.gitignore` and its `.gitattributes` on first
 * use. An ignore file an earlier rulecast wrote is brought up to date when it is exactly what
 * rulecast wrote; one the project edited, or an attributes file it wrote, is left alone.
 */
export function agentDir(root: string): string {
  const dir = path.join(root, AGENT_DIR)
  mkdirSync(dir, { recursive: true })
  const ignore = path.join(dir, ".gitignore")
  if (!existsSync(ignore) || OLD_AGENT_DIR_IGNORES.has(readFileSync(ignore, "utf8"))) {
    writeFileSync(ignore, AGENT_DIR_IGNORE)
  }
  const attributes = path.join(dir, ".gitattributes")
  if (!existsSync(attributes)) writeFileSync(attributes, AGENT_DIR_ATTRIBUTES)
  return dir
}

/**
 * The project-relative copy of a file under the rulecast home, for a pointer the agent will follow:
 * `<home>/repos/x/v1/doc.md` → `.rulecast/repos/x/v1/doc.md`. Null when the file is not under the
 * home or cannot be copied: the caller keeps the original pointer, which is no worse than before.
 */
export function copyIntoProject(root: string, home: string, file: string): string | null {
  const rest = path.relative(home, file)
  if (rest.startsWith("..") || path.isAbsolute(rest)) return null
  try {
    const target = path.join(agentDir(root), rest)
    mkdirSync(path.dirname(target), { recursive: true })
    copyFileSync(file, target)
    return path.join(AGENT_DIR, rest).split(path.sep).join("/")
  } catch {
    return null
  }
}

/** Kept per session: enough to follow a pointer delivered a turn or two ago, not a log. */
const KEEP = 3

/** The file exists because the message could not hold everything, so it holds everything. */
const UNLIMITED = { maxMatchesPerRule: Number.MAX_SAFE_INTEGER }

const safeSegment = (value: string) => value.replace(/[^A-Za-z0-9._-]/g, "_")

function markdown(delivery: Delivery, now: Date): string {
  const body = renderAgentText({ ...delivery, overflowPaths: [] }, UNLIMITED)
  return [
    `# rulecast delivery — ${now.toISOString()}`,
    "",
    "Too much to fit in one hook message. Everything rulecast found for the files in this session,",
    "with the doc section each rule cites:",
    "",
    body,
    "",
  ].join("\n")
}

/**
 * Writes the untrimmed delivery into `dir` (the pipeline passes `<root>/.rulecast/deliveries`, see
 * `AGENT_DIR`) and prunes this session's older ones.
 * Best effort: a hook must not fail because a file could not be written, and what the agent most
 * needs is in the message itself — this is the rest of it.
 */
export function writeOverflow(
  dir: string,
  session: string | null,
  delivery: Delivery,
  now: Date = new Date(),
): string | null {
  const prefix = safeSegment(session ?? "no-session")
  const file = path.join(dir, `${prefix}-${now.toISOString().replace(/[:.]/g, "-")}.md`)
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, markdown(delivery, now))
    const mine = readdirSync(dir)
      .filter((name) => name.startsWith(`${prefix}-`))
      .sort()
    for (const old of mine.slice(0, Math.max(0, mine.length - KEEP))) rmSync(path.join(dir, old), { force: true })
    return file
  } catch {
    return null
  }
}
