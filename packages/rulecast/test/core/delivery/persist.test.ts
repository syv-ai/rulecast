import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { appendFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, test } from "vitest"

import { AGENT_DIR_ATTRIBUTES, AGENT_DIR_IGNORE, agentDir, writeOverflow } from "../../../src/core/delivery/persist"
import { type Delivery, emptyDelivery } from "../../../src/core/types"
import { createRepo, git } from "../../helpers/git"

const MESSAGE = "{{file}}:{{line}} returns HTTP {{status}} straight from the service layer. Raise a domain exception."

function delivery(count: number): Delivery {
  return {
    ...emptyDelivery(),
    findings: Array.from({ length: count }, (_, index) => ({
      id: `f${index}`,
      rule: "backend/no-httpexception",
      severity: "error" as const,
      status: "new" as const,
      file: `app/services/f${index}.py`,
      line: index + 1,
      endLine: index + 1,
      column: 1,
      message: `app/services/f${index}.py:${index + 1} returns HTTP 404 straight from the service layer.`,
      count: 1,
      captures: { status: "404" },
    })),
    templates: { "backend/no-httpexception": MESSAGE },
    references: [{ ref: "conventions/backend.md#errors", state: "full", content: "## Errors\nRaise your own." }],
  }
}

const stateDir = () => mkdtempSync(path.join(tmpdir(), "rulecast-persist-"))
const at = (minute: number) => new Date(Date.UTC(2026, 8, 23, 12, minute, 0))

describe("writeOverflow", () => {
  test("writes every finding and the sections they cite, with no pointer back to itself", () => {
    const dir = stateDir()
    const file = writeOverflow(path.join(dir, "deliveries"), "s1", delivery(40), at(1))
    expect(file).not.toBeNull()
    const text = readFileSync(file!, "utf8")
    expect(text).toContain("# rulecast delivery — 2026-09-23T12:01:00.000Z")
    // Past max_matches_per_rule: the file is the copy that holds everything.
    expect(text).toContain("app/services/f39.py:40")
    expect(text).toContain("## Errors")
    expect(text).not.toContain("…and")
    expect(text).not.toContain("did not fit here")
  })

  test("keeps the session's three most recent and no more", () => {
    const dir = stateDir()
    const written = [1, 2, 3, 4, 5].map((minute) =>
      writeOverflow(path.join(dir, "deliveries"), "s1", delivery(3), at(minute)),
    )
    const left = readdirSync(path.join(dir, "deliveries")).sort()
    expect(left).toHaveLength(3)
    expect(left.map((name) => path.join(dir, "deliveries", name))).toEqual(written.slice(2))
  })

  test("prunes only its own session's files", () => {
    const dir = stateDir()
    for (const minute of [1, 2, 3, 4]) writeOverflow(path.join(dir, "deliveries"), "s1", delivery(1), at(minute))
    const other = writeOverflow(path.join(dir, "deliveries"), "s2", delivery(1), at(5))
    const left = readdirSync(path.join(dir, "deliveries"))
    expect(left).toHaveLength(4)
    expect(left).toContain(path.basename(other!))
  })

  test("a directory it cannot write to is not an error: the message is the delivery", () => {
    // A path *under a regular file*: mkdir there is ENOTDIR on every platform. Naming a real
    // system directory instead — /proc was the first attempt — is not portable, and on Linux it
    // left the vitest worker unable to exit.
    const file = path.join(stateDir(), "not-a-directory")
    writeFileSync(file, "x")
    expect(writeOverflow(path.join(file, "deliveries"), "s1", delivery(1), at(1))).toBeNull()
  })

  test("a session id with path separators cannot escape the deliveries directory", () => {
    const dir = stateDir()
    const file = writeOverflow(path.join(dir, "deliveries"), "../../escape", delivery(1), at(1))
    expect(file).not.toBeNull()
    expect(path.dirname(file!)).toBe(path.join(dir, "deliveries"))
  })
})

describe("agentDir", () => {
  /** The two texts earlier versions of rulecast wrote: before the committed baseline, and before the review log. */
  const OLD_IGNORES = [
    "# Written by rulecast: files its hooks point an agent at.\n*\n",
    "# Written by rulecast: files its hooks point an agent at, and the committed baseline.\n*\n!baseline.json\n",
  ]
  const read = (root: string, name: string) => readFileSync(path.join(root, ".rulecast", name), "utf8")

  test("a fresh directory gets the ignore file and the union merge for the review log", () => {
    const root = stateDir()
    agentDir(root)
    expect(read(root, ".gitignore")).toBe(AGENT_DIR_IGNORE)
    expect(AGENT_DIR_IGNORE).toContain("*\n!baseline.json\n!review.jsonl\n!.gitattributes\n")
    expect(read(root, ".gitattributes")).toBe(AGENT_DIR_ATTRIBUTES)
    expect(AGENT_DIR_ATTRIBUTES).toContain("review.jsonl merge=union\n")
  })

  test.each(OLD_IGNORES)("an ignore file an earlier rulecast wrote is brought up to date: %j", (old) => {
    const root = stateDir()
    mkdirSync(path.join(root, ".rulecast"))
    writeFileSync(path.join(root, ".rulecast/.gitignore"), old)
    agentDir(root)
    expect(read(root, ".gitignore")).toBe(AGENT_DIR_IGNORE)
  })

  test("an ignore or attributes file the project edited is left alone", () => {
    const root = stateDir()
    mkdirSync(path.join(root, ".rulecast"))
    const ignore = `${OLD_IGNORES[1]}!notes.md\n`
    writeFileSync(path.join(root, ".rulecast/.gitignore"), ignore)
    writeFileSync(path.join(root, ".rulecast/.gitattributes"), "*.json text\n")
    agentDir(root)
    expect(read(root, ".gitignore")).toBe(ignore)
    expect(read(root, ".gitattributes")).toBe("*.json text\n")
  })

  test("git ignores neither the review log nor the attributes file, and ignores the rest", async () => {
    const root = await createRepo({ "README.md": "x\n" })
    agentDir(root)
    for (const file of [".rulecast/review.jsonl", ".rulecast/.gitattributes", ".rulecast/baseline.json"]) {
      await expect(git(root, "check-ignore", "-q", file), file).rejects.toThrow()
    }
    await git(root, "check-ignore", "-q", ".rulecast/deliveries/s1.md")
  })

  test("two branches that each append to the review log merge without a conflict, keeping both lines", async () => {
    const root = await createRepo({ "README.md": "x\n" })
    const log = path.join(agentDir(root), "review.jsonl")
    writeFileSync(log, '{"ev":"first"}\n')
    await git(root, "add", ".rulecast")
    await git(root, "commit", "-q", "-m", "review")
    await git(root, "checkout", "-q", "-b", "other")
    await appendFile(log, '{"ev":"other"}\n')
    await git(root, "commit", "-q", "-am", "other review")
    await git(root, "checkout", "-q", "main")
    await appendFile(log, '{"ev":"main"}\n')
    await git(root, "commit", "-q", "-am", "main review")

    await git(root, "merge", "-q", "--no-edit", "other")
    const lines = readFileSync(log, "utf8").trim().split("\n")
    expect(lines.sort()).toEqual(['{"ev":"first"}', '{"ev":"main"}', '{"ev":"other"}'])
  })
})
