import { appendFile, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { beforeEach, describe, expect, test } from "vitest"

import { ADAPTERS } from "../../../src/adapters"
import type { Env } from "../../../src/core/home"
import { discoverTranscripts } from "../../../src/core/review/sources"

const jsonl = (records: readonly unknown[]) => records.map((item) => `${JSON.stringify(item)}\n`).join("")

async function write(file: string, text: string): Promise<string> {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, text)
  return file
}

/** Each agent's transcript layout, recorded from the adapters' readers (adapters/<agent>/transcript.ts). */
const claudeCode = (env: Env, launchDir: string, session: string, lines: unknown[]) =>
  write(
    path.join(env.HOME!, ".claude", "projects", launchDir.replace(/[^A-Za-z0-9]/g, "-"), `${session}.jsonl`),
    jsonl(lines),
  )

const codex = (env: Env, cwd: string, session: string, lines: unknown[]) =>
  write(
    path.join(env.CODEX_HOME!, "sessions", "2026", "12", "19", `rollout-${session}.jsonl`),
    jsonl([{ type: "session_meta", payload: { id: session, cwd } }, ...lines]),
  )

const pi = (env: Env, cwd: string, session: string, lines: unknown[]) =>
  write(
    path.join(
      env.PI_CODING_AGENT_DIR!,
      "sessions",
      `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`,
      `${session}.jsonl`,
    ),
    jsonl([{ type: "session", version: 3, id: session, cwd }, ...lines]),
  )

const PROMPT = { type: "user", message: { content: "use the repository, never the session" } }

let env: Env
let root: string
let elsewhere: string

beforeEach(async () => {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), "rulecast-transcripts-")))
  env = { HOME: home, CODEX_HOME: path.join(home, "codex"), PI_CODING_AGENT_DIR: path.join(home, "pi-agent") }
  root = path.join(home, "work", "project")
  elsewhere = path.join(home, "work", "other")
  await mkdir(root, { recursive: true })
  await mkdir(elsewhere, { recursive: true })
})

describe("discoverTranscripts", () => {
  test("each agent's sessions in this workspace, with their line counts; another workspace's are not listed", async () => {
    const claude = await claudeCode(env, root, "c1", [PROMPT, PROMPT])
    await claudeCode(env, elsewhere, "c2", [PROMPT])
    // A subagent's transcript is part of its session, not one of its own.
    await write(path.join(path.dirname(claude), "c1", "subagents", "agent-a.jsonl"), jsonl([PROMPT]))
    const codexFile = await codex(env, root, "x1", [PROMPT])
    await codex(env, elsewhere, "x2", [PROMPT])
    const piFile = await pi(env, root, "p1", [PROMPT, PROMPT, PROMPT])
    await pi(env, elsewhere, "p2", [PROMPT])

    expect(await discoverTranscripts([root], env, ADAPTERS)).toEqual([
      {
        kind: "transcript",
        id: "transcript:claude-code:c1",
        harness: "claude-code",
        session: "c1",
        path: claude,
        fromLine: 0,
        lines: 2,
      },
      {
        kind: "transcript",
        id: "transcript:codex:x1",
        harness: "codex",
        session: "x1",
        path: codexFile,
        fromLine: 0,
        lines: 2,
      },
      { kind: "transcript", id: "transcript:pi:p1", harness: "pi", session: "p1", path: piFile, fromLine: 0, lines: 4 },
    ])
  })

  test("nothing recorded: nothing listed", async () => {
    expect(await discoverTranscripts([root], env, ADAPTERS)).toEqual([])
  })

  test("a line still being written is not counted until it ends", async () => {
    const file = await claudeCode(env, root, "c1", [PROMPT])
    await appendFile(file, '{"type":"user","mess')
    expect((await discoverTranscripts([root], env, ADAPTERS))[0]).toMatchObject({ lines: 1 })
  })

  test("a resumed session appends: the same file, its earlier lines unchanged, the new ones counted", async () => {
    const files = [
      await claudeCode(env, root, "c1", [PROMPT]),
      await codex(env, root, "x1", [PROMPT]),
      await pi(env, root, "p1", [PROMPT]),
    ]
    const before = await discoverTranscripts([root], env, ADAPTERS)
    const earlier = await Promise.all(files.map((file) => readFile(file, "utf8")))
    for (const file of files) await appendFile(file, jsonl([PROMPT, PROMPT]))
    const after = await discoverTranscripts([root], env, ADAPTERS)
    expect(after.map(({ path, lines }) => ({ path, lines }))).toEqual(
      before.map(({ path, lines }) => ({ path, lines: lines + 2 })),
    )
    for (const [index, file] of files.entries()) {
      expect((await readFile(file, "utf8")).startsWith(earlier[index]!)).toBe(true)
    }
  })
})
