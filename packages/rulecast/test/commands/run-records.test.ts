import { readdirSync } from "node:fs"
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, test } from "vitest"

import { derive } from "../../src/core/stats/derive"
import {
  type FindingsRecord,
  RUN_AGENT,
  readFindingsLog,
  readRecordsFile,
  writeSegment,
} from "../../src/core/stats/log"
import { runCli } from "../helpers/cli"
import { localConfig } from "../helpers/config"
import { createRepo, git } from "../helpers/git"
import { stateDirFor, testEnv } from "../helpers/home"
import { claudeCodePayload } from "../helpers/payloads"

/**
 * `rulecast run --records <dir>`: a CI job or a cloud run writes the same findings records the
 * hooks do, one immutable segment file per invocation, for `review --from` to read.
 */
const NO_TODO = {
  id: "top/no-todo",
  name: "No TODO",
  files: "\\.py$",
  severity: "warning",
  detect: { regex: { pattern: "TODO" } },
  message: "{{file}}:{{line}} has a TODO.",
}
const NO_PRINT = {
  id: "backend/no-print",
  name: "No print",
  files: "\\.py$",
  detect: { regex: { pattern: "print\\(" } },
  message: "{{file}}:{{line}} prints.",
}

const outDir = () => mkdtemp(path.join(tmpdir(), "rulecast-records-"))

/** Every record in every segment under `dir`, oldest first. */
async function records(dir: string): Promise<FindingsRecord[]> {
  const all: FindingsRecord[] = []
  for (const name of readdirSync(dir)) all.push(...(await readRecordsFile(path.join(dir, name)))!.records)
  return all.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
}

const run = (root: string, ...args: string[]) => runCli(root, ["run", ...args])

describe("rulecast run --records", () => {
  test("two runs on a branch with a finding fixed between: the finding is fixed, one run later", async () => {
    const root = await createRepo({ ".rulecast-config.yaml": localConfig([NO_TODO]), "a.py": "x = 1\n" })
    await git(root, "checkout", "-q", "-b", "feat")
    const out = await outDir()
    await writeFile(path.join(root, "a.py"), "x = 1  # TODO\n")
    expect((await run(root, "--all-files", "--records", out)).code).toBe(0)
    await writeFile(path.join(root, "a.py"), "x = 1\n")
    expect((await run(root, "--all-files", "--records", out)).code).toBe(0)

    expect(readdirSync(out)).toHaveLength(2)
    const written = await records(out)
    expect(written.map(({ ev, s, a, p }) => [ev, s, a, p])).toEqual([
      ["run", "run:feat", RUN_AGENT, "."],
      ["run", "run:feat", RUN_AGENT, "."],
    ])
    expect(written[0]!.found).toEqual([expect.objectContaining({ r: "top/no-todo", f: "a.py", l: 1, o: "delivered" })])
    expect(derive(written)).toEqual([expect.objectContaining({ state: "fixed", turnsToFix: 1 })])
  })

  test("a records directory inside the repository is not checked as source", async () => {
    // A rule over every file, so a segment checked as source would show in `files`.
    const anyFile = { ...NO_TODO, files: "." }
    const root = await createRepo({ ".rulecast-config.yaml": localConfig([anyFile]), "a.py": "x = 1\n" })
    for (let index = 0; index < 2; index++) {
      expect((await run(root, "--all-files", "--records", "ci-out")).code).toBe(0)
    }
    const checked = (await records(path.join(root, "ci-out"))).map(({ files }) => files)
    expect(checked).toHaveLength(2)
    expect(checked[1]).toEqual(checked[0])
    expect(checked[0]).toContain("a.py")
  })

  test("named by another path to the same directory, it is still not checked as source", async () => {
    const anyFile = { ...NO_TODO, files: "." }
    const root = await createRepo({ ".rulecast-config.yaml": localConfig([anyFile]), "a.py": "x = 1\n" })
    const alias = path.join(await outDir(), "alias")
    await symlink(root, alias, "dir")
    for (let index = 0; index < 2; index++) {
      expect((await run(root, "--all-files", "--records", path.join(alias, "ci-out"))).code).toBe(0)
    }
    const checked = (await records(path.join(root, "ci-out"))).map(({ files }) => files)
    expect(checked[1]).toEqual(checked[0])
  })

  test("a file named with --files is checked, even in the records directory, in a git work tree or not", async () => {
    const anyFile = { ...NO_TODO, files: "." }
    const files = { ".rulecast-config.yaml": localConfig([anyFile]), "ci-out/note.py": "# TODO\n" }
    const plain = await outDir()
    for (const [name, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(plain, name)), { recursive: true })
      await writeFile(path.join(plain, name), text)
    }
    for (const root of [await createRepo(files), plain]) {
      const result = await run(root, "--files", "ci-out/note.py", "--records", "ci-out", "--format", "json")
      expect(JSON.parse(result.stdout).findings.map(({ file }: { file: string }) => file)).toEqual(["ci-out/note.py"])
    }
  })

  test("on a detached HEAD the session is the commit", async () => {
    const root = await createRepo({ ".rulecast-config.yaml": localConfig([NO_TODO]), "a.py": "x = 1\n" })
    const sha = await git(root, "rev-parse", "HEAD")
    await git(root, "checkout", "-q", "--detach")
    const out = await outDir()
    await run(root, "--all-files", "--records", out)
    expect((await records(out)).map(({ s }) => s)).toEqual([`run:${sha}`])
  })

  test("--records-session names the session and leaves the file selection alone", async () => {
    const root = await createRepo({ ".rulecast-config.yaml": localConfig([NO_TODO]), "a.py": "x = 1  # TODO\n" })
    const out = await outDir()
    const plain = await run(root, "--all-files", "--format", "json")
    const named = await run(root, "--all-files", "--format", "json", "--records", out, "--records-session", "x")
    expect(JSON.parse(named.stdout).checked).toEqual(JSON.parse(plain.stdout).checked)
    expect(JSON.parse(named.stdout).findings).toEqual(JSON.parse(plain.stdout).findings)
    expect((await records(out)).map(({ s, files }) => [s, files])).toEqual([["run:x", ["a.py"]]])
  })

  test("--records-session <branch> is the session a local run on that branch has, always prefixed (D47)", async () => {
    const root = await createRepo({ ".rulecast-config.yaml": localConfig([NO_TODO]), "a.py": "x = 1\n" })
    await git(root, "checkout", "-q", "-b", "feat")
    const local = await outDir()
    const ci = await outDir()
    await run(root, "--all-files", "--records", local)
    await run(root, "--all-files", "--records", ci, "--records-session", "feat")
    await run(root, "--all-files", "--records", ci, "--records-session", "run:feat")
    expect((await records(local)).map(({ s }) => s)).toEqual(["run:feat"])
    expect((await records(ci)).map(({ s }) => s).sort()).toEqual(["run:feat", "run:run:feat"])
  })

  test("nested configs: one segment, a record per project, each with its own project path", async () => {
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([NO_TODO]),
      "backend/.rulecast-config.yaml": localConfig([NO_PRINT]),
      "backend/x.py": "print(1)  # TODO\n",
    })
    const out = await outDir()
    expect((await run(root, "--all-files", "--records", out)).code).toBe(1)
    expect(readdirSync(out)).toHaveLength(1)
    const written = await records(out)
    expect(written.map(({ p, found }) => [p, found.map(({ r, f, o }) => `${r} ${f} ${o}`)]).sort()).toEqual([
      [".", ["top/no-todo backend/x.py delivered"]],
      ["backend", ["backend/no-print x.py blocked"]],
    ])
  })

  test("without --records nothing is written", async () => {
    const root = await createRepo({ ".rulecast-config.yaml": localConfig([NO_TODO]), "a.py": "x = 1  # TODO\n" })
    await run(root, "--all-files")
    expect(readdirSync(root).filter((name) => name.startsWith("findings"))).toEqual([])
    // A run is no agent's event: the local findings log stays the hooks' alone.
    expect((await readFindingsLog(stateDirFor(root))).records).toEqual([])
  })

  test("--records-session without --records, and --records where it means nothing, are usage errors", async () => {
    const root = await createRepo({ ".rulecast-config.yaml": localConfig([NO_TODO]), "a.py": "x = 1\n" })
    const out = await outDir()
    expect(await run(root, "--all-files", "--records-session", "x")).toMatchObject({
      code: 2,
      stderr: expect.stringContaining("--records-session needs --records"),
    })
    const message = path.join(out, "msg")
    await writeFile(message, "feat: x\n")
    expect(await run(root, "--commit-msg", message, "--records", out)).toMatchObject({
      code: 2,
      stderr: expect.stringContaining("--records does not apply to --commit-msg"),
    })
    expect(await runCli(root, ["fix", "--all-files", "--records", out])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining("--records does not apply to fix"),
    })
    expect(await runCli(root, ["try-repo", root, "--all-files", "--records", out])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining("--records does not apply to try-repo"),
    })
  })
})

describe("writeSegment", () => {
  const record: FindingsRecord = {
    v: 1,
    at: "2026-10-01T00:00:00.000Z",
    s: "run:feat",
    a: RUN_AGENT,
    ev: "run",
    p: ".",
    files: [],
    ran: {},
    found: [],
    ign: [],
  }

  test("names the file by its content, so the same records twice are one file", async () => {
    const out = path.join(await outDir(), "nested", "dir")
    const first = await writeSegment(out, [record])
    const second = await writeSegment(out, [record])
    expect(second).toBe(first)
    expect(path.basename(first)).toMatch(/^findings-[0-9a-f]{16}\.jsonl$/)
    expect(readdirSync(out)).toEqual([path.basename(first)])
    expect(await readFile(first, "utf8")).toBe(`${JSON.stringify(record)}\n`)
    expect(await writeSegment(out, [{ ...record, s: "other" }])).not.toBe(first)
  })
})

describe("hook records", () => {
  test("carry the project's path from the repository top", async () => {
    const repo = await createRepo({
      "backend/.rulecast-config.yaml": localConfig([NO_PRINT]),
      "backend/x.py": "x = 1\n",
    })
    const backend = path.join(repo, "backend")
    await writeFile(path.join(backend, "x.py"), "print(1)\n")
    const payload = claudeCodePayload("post-tool-use.edit", { root: backend, file: "x.py", sessionId: "s-p" })
    await runCli(backend, ["hook", "claude-code"], JSON.stringify(payload), { ...testEnv, CLAUDE_PROJECT_DIR: backend })
    const logged = (await readFindingsLog(stateDirFor(backend))).records
    expect(logged.map(({ ev, p }) => [ev, p])).toEqual([["edit", "backend"]])
  })
})
