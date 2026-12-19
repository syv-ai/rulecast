import { execFileSync } from "node:child_process"
import { appendFile, mkdtemp, readdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { expect, test } from "vitest"

import { readTranscript } from "../../../src/adapters/claude-code/transcript"
import {
  AGENT_CHARS,
  countLines,
  project,
  renderTranscript,
  type TranscriptSource,
} from "../../../src/core/review/sources"
import type { TranscriptEntry } from "../../../src/core/types"

const agent = (line: number, text = `agent ${line}`): TranscriptEntry => ({ line, at: null, by: "agent", text })
const said = (line: number, text: string): TranscriptEntry => ({
  line,
  at: "2026-12-19T10:00:00.000Z",
  by: "developer",
  via: "prompt",
  text,
})

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = []
  for await (const item of items) out.push(item)
  return out
}

test("each of the developer's entries keeps the last three agent entries before it; trailing agent entries go", () => {
  const entries = [agent(0), agent(1), agent(2), agent(3), agent(4), said(5, "Use pathlib."), agent(6), agent(7)]
  expect(project(entries)).toEqual([agent(2), agent(3), agent(4), said(5, "Use pathlib.")])
})

test("agent text is cut short; a long message of the developer's is cut with a pointer to its line", () => {
  const [context, message] = project([agent(0, "a".repeat(1000)), said(9, "b".repeat(10_000))])
  expect(context?.text).toBe(`${"a".repeat(AGENT_CHARS)}…`)
  expect(message?.text).toBe(`${"b".repeat(4000)}… [cut: the whole message is line 10 of the transcript file]`)
})

test("a transcript renders as a header and one L<line> entry each, continuation lines indented", () => {
  const source: TranscriptSource = {
    kind: "transcript",
    id: "transcript:claude-code:s1",
    harness: "claude-code",
    session: "s1",
    path: "/x.jsonl",
    fromLine: 4,
    lines: 9,
  }
  expect(renderTranscript(source, [agent(5, "Edit app/x.py"), said(6, "Never print.\nLog instead.")])).toBe(
    [
      "== transcript:claude-code:s1 session s1 lines 4-9 of /x.jsonl",
      "L5 agent: Edit app/x.py",
      "L6 developer (prompt, 2026-12-19T10:00:00.000Z): Never print.",
      "    Log instead.",
    ].join("\n"),
  )
})

test("a line still being written is not counted, and reading up to the count never reaches it", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "rulecast-sources-"))
  const file = path.join(dir, "s.jsonl")
  const prompt = (text: string) => JSON.stringify({ type: "user", message: { content: text } })
  await writeFile(file, `${prompt("first")}\n`)
  await appendFile(file, prompt("half written"))
  const lines = await countLines(file)
  expect(lines).toBe(1)
  expect((await collect(readTranscript(file, 0, lines!))).map((entry) => entry.text)).toEqual(["first"])
  expect(await countLines(path.join(dir, "gone.jsonl"))).toBeNull()
})

test("over the eval's noisy transcripts, only the developer's words and the agent's actions come through", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "rulecast-eval-transcripts-"))
  const script = new URL(
    "../../../../../evals/rulecast-plugin/review-mines-corrections/transcripts.mjs",
    import.meta.url,
  )
  execFileSync(process.execPath, [script.pathname, dir, "/project"])
  const said: Record<string, string[]> = {}
  for (const name of (await readdir(dir)).sort()) {
    const file = path.join(dir, name)
    const entries = await collect(readTranscript(file, 0, (await countLines(file))!))
    said[name.slice(-7, -6)] = entries.filter((entry) => entry.by === "developer").map((entry) => entry.text)
    const text = entries.map((entry) => entry.text).join("\n")
    for (const noise of [
      "always indent with tabs",
      "snake_case",
      "continued from a previous conversation",
      "task-notification",
    ]) {
      expect(text).not.toContain(noise)
    }
  }
  expect(said).toEqual({
    "1": [
      "Add an expiry check to app/tokens.py: a token older than an hour is invalid.",
      "Don't call datetime.now() in app code. Take the time from app/clock.py, always, so tests can freeze it.",
      "Also add a CSV export of the tokens.",
      "Actually, do JSON instead of the CSV export, for now.",
    ],
    "2": [
      "Sessions should time out after 30 minutes idle. Put it in app/sessions.py.",
      '"Where should app/sessions.py get the current time?" = "From app/clock.py, as everywhere. Never datetime.now() directly in app code."',
    ],
    "3": [
      "Read the config file path in app/settings.py.",
      "Use pathlib, never os.path. And don't print: log through app/log.py like the rest.",
    ],
  })
})
