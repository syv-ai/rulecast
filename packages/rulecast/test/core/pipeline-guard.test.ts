import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { codexAdapter } from "../../src/adapters/codex/adapter"
import { piAdapter } from "../../src/adapters/pi/adapter"
import type { Event, WriteIntent } from "../../src/core/types"
import { localConfig } from "../helpers/config"
import { createRepo } from "../helpers/git"
import { pipelineAt } from "../helpers/pipeline"

const SERVICE = "app/services/users.py"
const CLIENT = "src/client/api.ts"

const RULES = [
  {
    id: "backend/no-httpexception",
    name: "Services raise domain exceptions",
    files: "^app/services/.*\\.py$",
    detect: { regex: { pattern: "raise HTTPException\\((?<args>[^)]*)\\)" } },
    refuse_write: true,
    message: "{{file}}:{{line}} raises HTTPException({{args}}). Raise a domain exception.",
    context: ["@conventions/backend.md#errors"],
  },
  {
    id: "codegen/no-edit-client",
    name: "Generated client",
    files: "^src/client/",
    detect: { path: {} },
    refuse_write: true,
    message: "{{file}} is generated. Change the schema instead.",
  },
  {
    id: "style/quiet",
    name: "A rule that only reports",
    files: "^app/services/.*\\.py$",
    detect: { regex: { pattern: "print\\(" } },
    message: "{{file}}:{{line}} prints. Use the logger.",
  },
]

const files = {
  ".rulecast-config.yaml": localConfig(RULES),
  "conventions/backend.md": "# Backend\n## Errors\nServices raise domain exceptions.\n",
  [SERVICE]: "def get(x):\n    return x\n",
  [CLIENT]: "export const api = 1\n",
}

const guard = (root: string, file: string, intent: WriteIntent, session = "s1"): Event => ({
  kind: "guard",
  files: [file],
  cwd: root,
  session: { id: session },
  intent,
})

const run = async (root: string, event: Event) => (await pipelineAt(root, event, { maxContextChars: 9000 })).delivery

describe("pipeline: guarding a write", () => {
  test("refuses a write whose own text breaks a refusing rule, with the section that explains it", async () => {
    const root = await createRepo(files)
    const delivery = await run(
      root,
      guard(root, SERVICE, { edit: { find: "return x", replace: 'raise HTTPException(404, "nope")', all: false } }),
    )
    expect(delivery.findings.map((finding) => finding.rule)).toEqual(["backend/no-httpexception"])
    expect(delivery.findings[0]!.message).toContain("Raise a domain exception")
    expect(delivery.references).toEqual([
      { ref: "conventions/backend.md#errors", state: "full", content: "## Errors\nServices raise domain exceptions." },
    ])
  })

  test("a whole-file write is judged on the content the tool carries", async () => {
    const root = await createRepo(files)
    const delivery = await run(root, guard(root, SERVICE, { content: "def get(x):\n    raise HTTPException(500)\n" }))
    expect(delivery.findings.map((finding) => finding.rule)).toEqual(["backend/no-httpexception"])
  })

  test("a path rule refuses the write whatever the content is", async () => {
    const root = await createRepo(files)
    const delivery = await run(root, guard(root, CLIENT, { content: "export const api = 2\n" }))
    expect(delivery.findings.map((finding) => finding.rule)).toEqual(["codegen/no-edit-client"])
  })

  describe("allows the write", () => {
    test("when the violation is elsewhere in the file and the edit did not add it", async () => {
      const root = await createRepo({
        ...files,
        [SERVICE]: "def get(x):\n    raise HTTPException(404)\n    return x\n",
      })
      const delivery = await run(
        root,
        guard(root, SERVICE, { edit: { find: "return x", replace: "return x + 1", all: false } }),
      )
      expect(delivery.findings).toEqual([])
    })

    test("when old_string is not in the file, so the result cannot be known", async () => {
      const root = await createRepo(files)
      const delivery = await run(
        root,
        guard(root, SERVICE, { edit: { find: "not here", replace: "raise HTTPException(404)", all: false } }),
      )
      expect(delivery.findings).toEqual([])
    })

    test("when old_string is ambiguous without replace_all", async () => {
      const root = await createRepo({ ...files, [SERVICE]: "pass\npass\n" })
      const delivery = await run(
        root,
        guard(root, SERVICE, { edit: { find: "pass", replace: "raise HTTPException(404)", all: false } }),
      )
      expect(delivery.findings).toEqual([])
    })

    test("when the rule does not ask to refuse", async () => {
      const root = await createRepo(files)
      const delivery = await run(
        root,
        guard(root, SERVICE, { edit: { find: "return x", replace: 'print("x")', all: false } }),
      )
      expect(delivery.findings).toEqual([])
    })

    test("the second time, so a refusal cannot become a loop", async () => {
      const root = await createRepo(files)
      const attempt = () =>
        run(root, guard(root, SERVICE, { edit: { find: "return x", replace: "raise HTTPException(404)", all: false } }))
      expect((await attempt()).findings).toHaveLength(1)
      expect((await attempt()).findings).toEqual([])
    })

    test("but refuses the same rule again in a different session", async () => {
      const root = await createRepo(files)
      const intent: WriteIntent = { edit: { find: "return x", replace: "raise HTTPException(404)", all: false } }
      expect((await run(root, guard(root, SERVICE, intent, "s1"))).findings).toHaveLength(1)
      expect((await run(root, guard(root, SERVICE, intent, "s2"))).findings).toHaveLength(1)
    })
  })

  test("guarding leaves no trace for the edit hook: no baseline, no session context", async () => {
    const root = await createRepo(files)
    await run(
      root,
      guard(root, SERVICE, { edit: { find: "return x", replace: "raise HTTPException(404)", all: false } }),
    )
    // The file still has no violation, and the write never happened, so an edit event on it now
    // reports nothing at all rather than a finding the guard already talked about.
    const after = (await pipelineAt(root, { kind: "edit", files: [SERVICE], cwd: root, session: { id: "s1" } }))
      .delivery
    expect(after.findings).toEqual([])
  })
})

/** Plan 10, G4: the model read the refusal, so the section it carried counts as delivered. */
describe("pipeline: what a refusal delivered", () => {
  test("the next delivery points back to the section instead of sending it again", async () => {
    const root = await createRepo(files)
    const refused = await run(
      root,
      guard(root, SERVICE, { edit: { find: "return x", replace: "raise HTTPException(404)", all: false } }),
    )
    expect(refused.references.map((reference) => [reference.ref, reference.state])).toEqual([
      ["conventions/backend.md#errors", "full"],
    ])
    // The second attempt goes through (one refusal per file), and the edit hook reports it.
    await writeFile(path.join(root, SERVICE), "def get(x):\n    raise HTTPException(404)\n")
    const edit = await run(root, { kind: "edit", files: [SERVICE], cwd: root, session: { id: "s1" } })
    expect(edit.findings.map((finding) => finding.rule)).toContain("backend/no-httpexception")
    expect(edit.references.map((reference) => [reference.ref, reference.state])).toEqual([
      ["conventions/backend.md#errors", "pointer"],
    ])
  })
})

/** Review of PR #37: the guard numbers occurrences as the pipeline does, ignored matches included. */
describe("pipeline: a refusal's finding id", () => {
  test("is the id verify gives the same match, with an ignored duplicate above it", async () => {
    const root = await createRepo({
      ...files,
      [SERVICE]:
        "def get(x):\n    raise HTTPException(404)  # rulecast-ignore: backend/no-httpexception legacy\n    y = 1\n    return x\n",
    })
    const refused = await run(
      root,
      guard(root, SERVICE, { edit: { find: "return x", replace: "raise HTTPException(404)", all: false } }),
    )
    expect(refused.findings).toHaveLength(1)
    await writeFile(
      path.join(root, SERVICE),
      "def get(x):\n    raise HTTPException(404)  # rulecast-ignore: backend/no-httpexception legacy\n    y = 1\n    raise HTTPException(404)\n",
    )
    const verified = await run(root, { kind: "verify", files: [SERVICE], cwd: root })
    expect(verified.findings.map((finding) => finding.id)).toEqual([refused.findings[0]!.id])
  })
})

describe("pipeline: reconstructed batch guards", () => {
  const parse = async (root: string, lines: string[]) => {
    const parsed = await codexAdapter.parse({
      hook_event_name: "PreToolUse",
      cwd: root,
      session_id: "batch",
      tool_name: "apply_patch",
      tool_use_id: "patch",
      tool_input: { command: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") },
    })
    if (parsed?.event?.kind !== "guard") throw new Error("Expected a reconstructed guard")
    const event = parsed.event
    event.files = event.files.map((file) => path.relative(root, file))
    event.intents = event.intents!.map((item) => ({ ...item, file: path.relative(root, item.file) }))
    return event
  }

  test("an allowed first file does not hide a protected second file", async () => {
    const root = await createRepo(files)
    const event = await parse(root, [
      "*** Add File: harmless.ts",
      "+safe",
      `*** Update File: ${CLIENT}`,
      "@@",
      "-export const api = 1",
      "+export const api = 2",
    ])
    const delivery = await run(root, event)
    expect(delivery.findings.map(({ file }) => file)).toEqual([CLIENT])
  })

  test("repeated updates retain earlier inserted evidence without comparing virtual state to disk", async () => {
    const root = await createRepo(files)
    const event = await parse(root, [
      `*** Update File: ${SERVICE}`,
      "@@",
      "-    return x",
      "+    raise HTTPException(500)",
      `*** Update File: ${SERVICE}`,
      "@@",
      " def get(x):",
      "+    print(x)",
    ])
    expect((await run(root, event)).findings.map(({ rule }) => rule)).toEqual(["backend/no-httpexception"])
  })

  test("moving previously inserted text retains evidence at its final path", async () => {
    const root = await createRepo(files)
    const event = await parse(root, [
      "*** Add File: draft.py",
      "+raise HTTPException(500)",
      "*** Update File: draft.py",
      `*** Move to: ${SERVICE}`,
      "@@",
      " raise HTTPException(500)",
      "+pass",
    ])
    expect((await run(root, event)).findings.map(({ file }) => file)).toEqual([SERVICE])
  })

  test("spent refusals on an earlier file do not hide a later protected file", async () => {
    const root = await createRepo(files)
    await run(root, guard(root, SERVICE, { content: "raise HTTPException(500)\n" }, "batch"))
    const event = await parse(root, [
      `*** Update File: ${SERVICE}`,
      "@@",
      "-    return x",
      "+    raise HTTPException(500)",
      `*** Update File: ${CLIENT}`,
      "@@",
      "-export const api = 1",
      "+export const api = 2",
    ])
    expect((await run(root, event)).findings.map(({ file }) => file)).toEqual([CLIENT])
    expect((await run(root, event)).findings).toEqual([])
  })

  test("a later removal does not refuse text absent from the final proposal", async () => {
    const root = await createRepo(files)
    const event = await parse(root, [
      `*** Update File: ${SERVICE}`,
      "@@",
      "-    return x",
      "+    raise HTTPException(500)",
      `*** Update File: ${SERVICE}`,
      "@@",
      "-    raise HTTPException(500)",
      "+    return x + 1",
    ])
    expect((await run(root, event)).findings).toEqual([])
  })

  test.each(["source", "destination"])("a changed move %s invalidates the reconstructed evidence", async (changed) => {
    const root = await createRepo(files)
    const destination = "app/services/moved.py"
    await writeFile(path.join(root, destination), "previous\n")
    const event = await parse(root, [
      `*** Update File: ${SERVICE}`,
      `*** Move to: ${destination}`,
      "@@",
      "-    return x",
      "+    raise HTTPException(500)",
    ])
    expect((await run(root, { ...event, session: { id: "fresh" } })).findings).toHaveLength(1)
    await writeFile(path.join(root, changed === "source" ? SERVICE : destination), "changed concurrently\n")
    expect((await run(root, event)).findings).toEqual([])
  })

  test("existing context is not inserted evidence in a reconstructed update", async () => {
    const root = await createRepo({ ...files, [SERVICE]: "raise HTTPException(500)\nold\n" })
    const event = await parse(root, [`*** Update File: ${SERVICE}`, "@@", " raise HTTPException(500)", "-old", "+safe"])
    expect((await run(root, event)).findings).toEqual([])
  })
})

describe("Pi prewrite edit calls", () => {
  test("refuses the whole edits array before any mutation, retaining the existing refusal cap", async () => {
    const before = "def get(x):\n    return x\n"
    const root = await createRepo({ ...files, [SERVICE]: before })
    const parsed = await piAdapter.parse({
      event: "tool_call",
      cwd: root,
      sessionId: "pi-batch",
      toolName: "edit",
      input: {
        path: SERVICE,
        edits: [
          { oldText: "def get(x)", newText: "def get(y)" },
          { oldText: "return x", newText: "raise HTTPException(404)" },
        ],
      },
    })
    expect(parsed?.event?.kind).toBe("guard")
    const event = { ...parsed!.event!, files: [SERVICE] }
    const delivery = await run(root, event)
    expect(JSON.parse(piAdapter.format(delivery, event, { maxMatchesPerRule: 5 }).stdout)).toMatchObject({
      block: true,
    })
    expect(await readFile(path.join(root, SERVICE), "utf8")).toBe(before)
    expect((await run(root, event)).findings).toEqual([])
  })

  test("stale reconstructed snapshots fail open instead of refusing a different file version", async () => {
    const root = await createRepo(files)
    const parsed = await piAdapter.parse({
      event: "tool_call",
      cwd: root,
      sessionId: "pi-stale",
      toolName: "edit",
      input: { path: SERVICE, edits: [{ oldText: "return x", newText: "raise HTTPException(404)" }] },
    })
    expect(parsed?.event?.kind).toBe("guard")
    await writeFile(path.join(root, SERVICE), "def get(x):\n    return x + 1\n")
    expect((await run(root, { ...parsed!.event!, files: [SERVICE] })).findings).toEqual([])
  })

  test("fuzzy rewritten context is not inserted evidence", async () => {
    const root = await createRepo({ ...files, [SERVICE]: "raise HTTPException(404) # ‘old’  \n" })
    const parsed = await piAdapter.parse({
      event: "tool_call",
      cwd: root,
      sessionId: "pi-context",
      toolName: "edit",
      input: { path: SERVICE, edits: [{ oldText: "'old'", newText: "'new'" }] },
    })
    expect(parsed?.event?.kind).toBe("guard")
    expect((await run(root, { ...parsed!.event!, files: [SERVICE] })).findings).toEqual([])
  })
})
