import { mkdir, readFile, realpath, utimes, writeFile } from "node:fs/promises"
import path from "node:path"
import { expect, test } from "vitest"

import { listPiSessions, piSessionsDir, readPiSession } from "../../../src/adapters/pi/transcript"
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
