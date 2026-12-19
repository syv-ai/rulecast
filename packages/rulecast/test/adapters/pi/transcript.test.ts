import { mkdir, readFile, realpath, utimes, writeFile } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { expect, test } from "vitest"

import { listPiSessions, piSessionsDir, readPiSession, readTranscript } from "../../../src/adapters/pi/transcript"
import { createProject } from "../../helpers/project"

const fixture = path.join(import.meta.dirname, "../../fixtures/pi-session.jsonl")

async function transcript(root: string, dir: string, name = "native.jsonl"): Promise<string> {
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, name)
  await writeFile(file, (await readFile(fixture, "utf8")).replaceAll("/project", await realpath(root)))
  return file
}

test("reconstructs successful native batch/fuzzy edits from full reads and whole writes without attributing unknown overwrites", async () => {
  const root = await createProject({ "app/services/missing.py": "pass\n" })
  const file = await transcript(root, await createProject({}))
  const session = await readPiSession({ session: "native", file, modified: 1 }, root)
  expect(session.agents).toEqual([
    {
      agent: "main",
      unknown: 3,
      turns: [
        {
          index: 0,
          edits: [
            {
              file: "app/services/users.py",
              before: "raise HTTPException(404)\npass\nprint(“old”)\n",
              after: 'raise HTTPException(404)\nraise HTTPException(500)\nprint("new")\n',
            },
          ],
        },
        {
          index: 1,
          edits: [
            {
              file: "app/services/orders.py",
              before: "raise HTTPException(404)\npass\n",
              after: "raise HTTPException(404)\nraise HTTPException(501)\n",
            },
          ],
        },
      ],
    },
  ])
})

test("follows the last persisted leaf's parents, excluding abandoned calls and future baselines, without inferring fork agents", async () => {
  const root = await createProject({})
  const file = await transcript(root, await createProject({}))
  const records = (await readFile(file, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  records[0].parentSession = "/unread/parent.jsonl"
  const firstUser = records.find((record) => record.message?.role === "user")
  const editCall = records.find((record) => record.message?.content?.[0]?.id === "known")
  const editResult = records.find((record) => record.message?.toolCallId === "known")
  records.push(
    { ...editCall, id: "branch-call", parentId: firstUser.id },
    { ...editResult, id: "branch-result", parentId: "branch-call" },
  )
  await writeFile(file, records.map((record) => JSON.stringify(record)).join("\n"))
  expect((await readPiSession({ session: "fork", file, modified: 1 }, root)).agents).toEqual([
    { agent: "main", turns: [], unknown: 1 },
  ])
})

test("incomplete, truncated, non-text and uncorrelated read results never establish a whole-file baseline", async () => {
  const root = await createProject({})
  const dir = await createProject({})
  for (const variant of ["offset", "truncation", "image", "uncorrelated"]) {
    const file = await transcript(root, dir, `${variant}.jsonl`)
    const records = (await readFile(file, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    const call = records.find((record) => record.message?.content?.[0]?.id === "read-users").message
    const result = records.find((record) => record.message?.toolCallId === "read-users").message
    if (variant === "offset") call.content[0].arguments.offset = 2
    if (variant === "truncation") result.details = { truncation: { truncated: true } }
    if (variant === "image") result.content = [{ type: "image", data: "AA==", mimeType: "image/png" }]
    if (variant === "uncorrelated") result.toolCallId = "other"
    await writeFile(file, records.map((record) => JSON.stringify(record)).join("\n"))
    const session = await readPiSession({ session: variant, file, modified: 1 }, root)
    expect(session.agents[0]).toMatchObject({ unknown: 4 })
    expect(session.agents[0]!.turns.flatMap((turn) => turn.edits).map((edit) => edit.file)).toEqual([
      "app/services/orders.py",
    ])
  }
})

test("discovers exact cwd metadata before limiting newest sessions, with independent forks and native overrides", async () => {
  const root = await realpath(await createProject({}))
  const home = await createProject({})
  const env = { HOME: home }
  const dir = await piSessionsDir(root, env)
  const old = await transcript(root, dir, "old.jsonl")
  await utimes(old, 1, 1)
  const latest = await transcript(root, dir)
  await utimes(latest, 10, 10)
  const fork = await transcript(root, dir, "fork.jsonl")
  await writeFile(
    fork,
    (await readFile(fork, "utf8")).replace('"id": "pi-native"', '"id": "fork", "parentSession": "/parent.jsonl"'),
  )
  await utimes(fork, 20, 20)
  await transcript(await createProject({}), dir, "foreign.jsonl")
  await writeFile(path.join(dir, "broken.jsonl"), '{"type":')
  const listed = await listPiSessions(dir, root, 1)
  expect(listed.map((entry) => entry.file)).toEqual([fork])
  expect(await listPiSessions(dir, root, 20)).toHaveLength(3)
  expect(await piSessionsDir(root, { HOME: home, PI_CODING_AGENT_DIR: "~/custom-agent" })).toBe(
    path.join(home, "custom-agent", "sessions", `--${root.slice(1).replaceAll("/", "-")}--`),
  )
  await mkdir(path.join(root, ".pi"))
  await writeFile(path.join(root, ".pi/settings.json"), JSON.stringify({ sessionDir: "project-sessions" }))
  expect(await piSessionsDir(root, env)).toBe(path.join(root, "project-sessions"))
  expect(await piSessionsDir(root, { ...env, PI_CODING_AGENT_SESSION_DIR: "~/env-sessions" })).toBe(
    path.join(home, "env-sessions"),
  )
  expect(await piSessionsDir(root, { ...env, PI_CODING_AGENT_SESSION_DIR: "elsewhere" }, "explicit")).toBe(
    path.join(root, "explicit"),
  )
})

test.each(["at", "url", "unicode", "tilde"])(
  "correlates %s read paths with ordinary edit paths using only recorded content",
  async (form) => {
    const root = await realpath(await createProject({}))
    const file = await transcript(root, await createProject({}))
    const records = (await readFile(file, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    const name = "app/services/user names.py"
    const read = records.find((record) => record.message?.content?.[0]?.id === "read-users").message.content[0]
    read.arguments.path =
      form === "at"
        ? `@${name}`
        : form === "url"
          ? pathToFileURL(path.join(root, name)).href
          : form === "unicode"
            ? name.replace(" ", "\u00a0")
            : `~/${name}`
    const edit = records.find((record) => record.message?.content?.[0]?.id === "batch").message.content[0]
    edit.arguments.path = name
    await writeFile(file, records.map((record) => JSON.stringify(record)).join("\n"))
    const session = await readPiSession({ session: form, file, modified: 1 }, root, { HOME: root })
    expect(session.agents[0]!.turns[0]!.edits).toEqual([
      {
        file: name,
        before: "raise HTTPException(404)\npass\nprint(“old”)\n",
        after: 'raise HTTPException(404)\nraise HTTPException(500)\nprint("new")\n',
      },
    ])
  },
)

test.each(["write", "edit"])(
  "invalidates a baseline after failed %s which may already have mutated the file",
  async (tool) => {
    const root = await createProject({})
    const file = await transcript(root, await createProject({}))
    const records = (await readFile(file, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    const failed = records.find((record) => record.message?.content?.[0]?.id === "failed").message.content[0]
    failed.name = tool
    failed.arguments = {
      path: "app/services/users.py",
      content: "partial side effect\n",
      oldText: "raise HTTPException(500)",
      newText: "partial side effect",
    }
    const result = records.find((record) => record.message?.toolCallId === "failed").message
    result.toolName = tool
    result.content = [{ type: "text", text: "Aborted after writing" }]
    let parentId = records.at(-1).id
    const add = (message: unknown) => {
      const id = `later-${records.length}`
      records.push({ type: "message", id, parentId, message })
      parentId = id
    }
    for (const [id, name, args] of [
      [
        "after-failure",
        "edit",
        { path: "app/services/users.py", oldText: "raise HTTPException(500)", newText: "stale match" },
      ],
      ["reset", "write", { path: "app/services/users.py", content: "fresh baseline\n" }],
      ["fresh", "edit", { path: "app/services/users.py", oldText: "fresh baseline", newText: "fresh update" }],
    ] as const) {
      add({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id, name, arguments: args }] })
      add({
        role: "toolResult",
        toolCallId: id,
        toolName: name,
        isError: false,
        content: [{ type: "text", text: "Updated" }],
      })
    }
    await writeFile(file, records.map((record) => JSON.stringify(record)).join("\n"))
    const session = await readPiSession({ session: tool, file, modified: 1 }, root)
    expect(session.agents[0]!.unknown).toBe(5)
    expect(
      session.agents[0]!.turns.flatMap((turn) => turn.edits).filter((edit) => edit.file === "app/services/users.py"),
    ).toEqual([
      {
        file: "app/services/users.py",
        before: "raise HTTPException(404)\npass\nprint(“old”)\n",
        after: 'raise HTTPException(404)\nraise HTTPException(500)\nprint("new")\n',
      },
      { file: "app/services/users.py", before: "fresh baseline\n", after: "fresh update\n" },
    ])
  },
)

test("readTranscript: only the active branch, so an abandoned branch is never context", async () => {
  const root = await createProject({})
  const file = path.join(root, "session.jsonl")
  const message = (id: string, parentId: string | null, role: string, content: unknown) => ({
    type: "message",
    id,
    parentId,
    timestamp: id,
    message: { role, content },
  })
  const records = [
    { type: "session", version: 3, id: "s", cwd: root },
    message("u1", null, "user", "Read the settings path."),
    message("a1", "u1", "assistant", [{ type: "text", text: "Using os.path." }]),
    message("u2", "a1", "user", [{ type: "text", text: "Abandoned: use strings." }]),
    message("a2", "u2", "assistant", [
      { type: "toolCall", id: "x", name: "edit", arguments: { path: "abandoned.py" } },
    ]),
    message("u3", "a1", "user", [{ type: "text", text: "Use pathlib, never os.path." }]),
    // A skill or template Pi expands into the user's message is not the developer's words.
    message("u4", "u3", "user", '<skill name="rulecast-review">\n# Review the rulecast harness\n</skill>'),
    message("a3", "u4", "assistant", [
      { type: "toolCall", id: "y", name: "edit", arguments: { path: "app/settings.py" } },
    ]),
  ]
  await writeFile(file, records.map((record) => `${JSON.stringify(record)}\n`).join(""))
  const entries = []
  for await (const entry of readTranscript(file, 0, records.length)) entries.push(entry)
  expect(entries).toEqual([
    { line: 1, at: "u1", by: "developer", via: "prompt", text: "Read the settings path." },
    { line: 2, at: "a1", by: "agent", text: "Using os.path." },
    { line: 5, at: "u3", by: "developer", via: "prompt", text: "Use pathlib, never os.path." },
    { line: 7, at: "a3", by: "agent", text: "edit app/settings.py" },
  ])
  // Up to line 5 (not read), the active branch ends at a2: the branch the developer later left.
  const before = []
  for await (const entry of readTranscript(file, 3, 5)) before.push(entry.line)
  expect(before).toEqual([3, 4])
})
