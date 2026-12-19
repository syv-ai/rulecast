import { mkdir, readFile, realpath, utimes, writeFile } from "node:fs/promises"
import path from "node:path"
import { expect, test } from "vitest"

import {
  codexSessionsDir,
  listCodexSessions,
  readCodexSession,
  readTranscript,
} from "../../../src/adapters/codex/transcript"
import { createProject } from "../../helpers/project"

const fixture = path.join(import.meta.dirname, "../../fixtures/codex-rollout.jsonl")

async function rollout(root: string, dir: string, name = "rollout.jsonl"): Promise<string> {
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, name)
  await writeFile(file, (await readFile(fixture, "utf8")).replaceAll("/project", await realpath(root)))
  return file
}

test("reconstructs successful recorded edits, not failed attempts, shell reads, or current files", async () => {
  const root = await createProject({ "app/services/missing.py": "raise HTTPException(404)\n" })
  const home = await createProject({})
  const file = await rollout(root, path.join(home, "sessions/2026/12/13"))
  const session = await readCodexSession({ session: "native", file, modified: 1 }, root)
  expect(session.agents).toEqual([
    {
      agent: "main",
      unknown: 2,
      turns: [
        {
          index: 0,
          edits: [
            {
              file: "app/services/orders.py",
              before: "raise HTTPException(400)\n",
              after: "raise HTTPException(500)\n",
            },
          ],
        },
        {
          index: 1,
          edits: [{ file: "app/services/orders.py", before: "raise HTTPException(500)\n", after: "pass\n" }],
        },
      ],
    },
  ])
})

test("discovers nested and archived sessions for the exact cwd, limits newest sessions, and correlates native children", async () => {
  const root = await createProject({})
  const home = await createProject({})
  const sessions = codexSessionsDir({ CODEX_HOME: home })
  const native = await rollout(root, path.join(sessions, "2026/12/13"))
  await utimes(native, 10, 10)
  const old = await rollout(root, path.join(home, "archived_sessions"), "older.jsonl")
  await writeFile(old, (await readFile(old, "utf8")).replaceAll("11111111-1111-4111-8111-111111111111", "older"))
  await utimes(old, 1, 1)
  const child = path.join(sessions, "child.jsonl")
  await writeFile(
    child,
    JSON.stringify({
      type: "session_meta",
      payload: {
        id: "child",
        cwd: await realpath(root),
        source: { subagent: { thread_spawn: { parent_thread_id: "11111111-1111-4111-8111-111111111111", depth: 1 } } },
      },
    }),
  )
  await utimes(child, 20, 20)
  for (const [index, source] of [
    { subagent: "compact" },
    { subagent: "review" },
    { subagent: "memory_consolidation" },
    { subagent: { other: "synthetic" } },
    { internal: "guardian" },
    { internal: "memory_consolidation" },
  ].entries()) {
    const synthetic = path.join(sessions, `synthetic-${index}.jsonl`)
    await writeFile(
      synthetic,
      JSON.stringify({
        type: "session_meta",
        payload: { id: `synthetic-${index}`, cwd: await realpath(root), source },
      }),
    )
    await utimes(synthetic, 100 + index, 100 + index)
  }
  await rollout(await createProject({}), sessions, "foreign.jsonl")
  await writeFile(path.join(sessions, "broken.jsonl"), '{"type":')
  const listed = await listCodexSessions(sessions, root, 1)
  expect(listed.map((entry) => entry.session)).toEqual(["11111111-1111-4111-8111-111111111111"])
  const result = await readCodexSession(listed[0]!, root)
  expect(result.agents.map((agent) => agent.agent)).toEqual(["main", "child"])
  expect((await listCodexSessions(sessions, root, 5)).map((entry) => entry.session)).toEqual([
    "11111111-1111-4111-8111-111111111111",
    "older",
  ])
  expect(await listCodexSessions(sessions, root, 0)).toEqual([])
  expect(await listCodexSessions(path.join(home, "absent"), root, 1)).toEqual([])
})

test("tracks recorded moves, deletes and recreation without loading a baseline from disk", async () => {
  const root = await createProject({})
  const file = path.join(root, "recorded.jsonl")
  const patches = [
    "*** Add File: a.py\n+one",
    "*** Add File: b.py\n+old",
    "*** Update File: a.py\n*** Move to: b.py\n@@\n-one\n+two",
    "*** Delete File: b.py",
    "*** Add File: b.py\n+three",
    "*** Add File: a.py\n+recreated",
    "*** Update File: a.py\n@@\n-one\n+bad",
  ]
  const lines = patches.flatMap((patch, index) => [
    {
      type: "response_item",
      payload: {
        type: "function_call",
        name: "apply_patch",
        call_id: String(index),
        arguments: JSON.stringify({ patch: `*** Begin Patch\n${patch}\n*** End Patch` }),
      },
    },
    {
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: String(index),
        output: JSON.stringify({ output: "Success", metadata: { exit_code: 0 } }),
      },
    },
  ])
  await writeFile(file, lines.map((line) => JSON.stringify(line)).join("\n"))
  const session = await readCodexSession({ session: "moves", file, modified: 1 }, root)
  expect(session.agents[0]?.unknown).toBe(3)
  expect(session.agents[0]?.turns[0]?.edits).toEqual([
    { file: "a.py", before: "one\n", after: "" },
    { file: "b.py", before: "old\n", after: "two\n" },
    { file: "b.py", before: "two\n", after: "" },
    { file: "b.py", before: null, after: "three\n" },
    { file: "a.py", before: null, after: "recreated\n" },
  ])
})

test("correlates shell variants and output types, preserves patch whitespace, and resolves recorded workdirs", async () => {
  const root = await createProject({})
  const file = path.join(root, "recorded.jsonl")
  const patch = "*** Begin Patch\n*** Add File: a.py\n+one  \n*** Update File: a.py\n@@\n-one  \n+two  \n*** End Patch"
  const calls = [
    { name: "shell", arguments: JSON.stringify({ command: ["apply_patch", patch], workdir: "first" }) },
    {
      name: "shell_command",
      arguments: JSON.stringify({ command: `apply_patch <<'PATCH'\n${patch}\nPATCH`, workdir: "second" }),
    },
    {
      name: "shell",
      arguments: JSON.stringify({ command: ["bash", "-lc", `apply_patch <<PATCH\n${patch}\nPATCH`], workdir: "third" }),
    },
  ]
  const lines: object[] = [{ type: "event_msg", payload: { type: "user_message", message: "Create files" } }]
  for (const [index, call] of calls.entries()) {
    lines.push({ type: "response_item", payload: { type: "function_call", call_id: String(index), ...call } })
    lines.push({
      type: "response_item",
      payload: { type: "custom_tool_call_output", call_id: String(index), output: "Exit code: 0\nOutput:\n" },
    })
    lines.push({
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: String(index),
        output: "Exit code: 0\nWall time: 0 seconds\nOutput:\nSuccess",
      },
    })
    lines.push({
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: String(index),
        output: "Exit code: 0\nWall time: 0 seconds\nOutput:\nSuccess",
      },
    })
  }
  lines.push({ type: "turn_context", payload: { cwd: path.dirname(root) } })
  lines.push({
    type: "response_item",
    payload: { type: "custom_tool_call", call_id: "outside", name: "apply_patch", input: patch },
  })
  lines.push({
    type: "response_item",
    payload: {
      type: "custom_tool_call_output",
      call_id: "outside",
      output: "Exit code: 0\nWall time: 0 seconds\nOutput:\nSuccess",
    },
  })
  await writeFile(file, lines.map((line) => JSON.stringify(line)).join("\n"))
  const result = await readCodexSession({ session: "shells", file, modified: 1 }, root)
  expect(result.agents).toEqual([
    {
      agent: "main",
      unknown: 3,
      turns: [
        {
          index: 0,
          edits: [
            { file: "first/a.py", before: "one  \n", after: "two  \n" },
            { file: "second/a.py", before: "one  \n", after: "two  \n" },
            { file: "third/a.py", before: "one  \n", after: "two  \n" },
          ],
        },
      ],
    },
  ])
})

test("retains real root session sources", async () => {
  const root = await createProject({})
  const sessions = await createProject({})
  const sources = ["cli", "vscode", "exec", "mcp", { custom: "integration" }, "unknown"]
  for (const [index, source] of sources.entries()) {
    await writeFile(
      path.join(sessions, `${index}.jsonl`),
      JSON.stringify({ type: "session_meta", payload: { id: String(index), cwd: await realpath(root), source } }),
    )
  }
  expect((await listCodexSessions(sessions, root, 20)).map((entry) => entry.session).sort()).toEqual(
    sources.map((_, index) => String(index)),
  )
})

test("readTranscript: the developer's words are user_message events, never injected user records", async () => {
  const root = await createProject({})
  const file = path.join(root, "rollout.jsonl")
  const records = [
    { timestamp: "t0", type: "session_meta", payload: { id: "s", cwd: root } },
    {
      timestamp: "t1",
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "<environment_context>\n<cwd>/x</cwd>\n</environment_context>" }],
      },
    },
    {
      timestamp: "t2",
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "# AGENTS.md instructions\nAlways use tabs." }],
      },
    },
    { timestamp: "t3", type: "event_msg", payload: { type: "user_message", message: "Add a CSV export." } },
    {
      timestamp: "t4",
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Adding it with print debugging." }],
      },
    },
    {
      timestamp: "t5",
      type: "response_item",
      payload: {
        type: "function_call",
        name: "exec_command",
        arguments: JSON.stringify({ cmd: "rg --files" }),
        call_id: "c1",
      },
    },
    {
      timestamp: "t6",
      type: "response_item",
      payload: { type: "function_call_output", call_id: "c1", output: "a\nb" },
    },
    {
      timestamp: "t7",
      type: "event_msg",
      payload: { type: "user_message", message: "Never print; log through app/log.py." },
    },
  ]
  await writeFile(file, records.map((record) => `${JSON.stringify(record)}\n`).join(""))
  const entries = []
  for await (const entry of readTranscript(file, 0, records.length)) entries.push(entry)
  expect(entries).toEqual([
    { line: 3, at: "t3", by: "developer", via: "prompt", text: "Add a CSV export." },
    { line: 4, at: "t4", by: "agent", text: "Adding it with print debugging." },
    { line: 5, at: "t5", by: "agent", text: "exec_command rg --files" },
    { line: 7, at: "t7", by: "developer", via: "prompt", text: "Never print; log through app/log.py." },
  ])
  const later = []
  for await (const entry of readTranscript(file, 4, 7)) later.push(entry.line)
  expect(later).toEqual([4, 5])
})
