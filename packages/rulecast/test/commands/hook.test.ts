import { existsSync, readFileSync, realpathSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { z } from "zod"

import { hookCommand } from "../../src/commands/hook"
import { createRegistry } from "../../src/core/detection/registry"
import type { Detector } from "../../src/core/types"
import { builtinDetectors } from "../../src/detectors"
import { captureIo, runCli } from "../helpers/cli"
import { localConfig } from "../helpers/config"
import { createFixture, fixtureFiles, fixtureRules } from "../helpers/fixture"
import { createRepo } from "../helpers/git"
import { stateDirFor, testEnv } from "../helpers/home"
import { claudeCodePayload } from "../helpers/payloads"
import { createProject } from "../helpers/project"
import { stopVerdict } from "../helpers/stop"

const USERS = "app/services/users.py"
const VIOLATION = "def get():\n    raise HTTPException(404)\n    raise HTTPException(500)\n"

function hook(root: string, name: string, file?: string) {
  const payload = claudeCodePayload(name, { root, file, sessionId: "s1" })
  return runCli(root, ["hook", "claude-code"], JSON.stringify(payload))
}

const additionalContext = (stdout: string): string => JSON.parse(stdout).hookSpecificOutput.additionalContext

describe("rulecast hook claude-code", () => {
  test("a read delivers the conventions for the file", async () => {
    const root = await createFixture()
    const result = await hook(root, "post-tool-use.read.complete", USERS)
    expect(result.code).toBe(0)
    expect(additionalContext(result.stdout)).toContain("--- conventions/backend.md#services ---")
    expect(readFileSync(path.join(stateDirFor(root), "root"), "utf8")).toBe(`${realpathSync(root)}\n`)
    // The hook wires the pipeline to the state directory it created: session state lands under it.
    expect(existsSync(path.join(stateDirFor(root), "sessions", "s1", "baseline.jsonl"))).toBe(true)
  })

  test("an edit reports the new violation and Stop blocks on it", async () => {
    const root = await createFixture()
    await hook(root, "post-tool-use.read.complete", USERS)
    await writeFile(path.join(root, USERS), VIOLATION)
    expect(additionalContext((await hook(root, "post-tool-use.edit", USERS)).stdout)).toContain(
      "raises HTTPException(500)",
    )
    const stop = stopVerdict((await hook(root, "stop")).stdout)
    expect(stop.decision).toBe("block")
    expect(stop.reason).toContain("raises HTTPException(500)")
  })

  test("the compaction summariser's SubagentStop is not verified", async () => {
    const root = await createFixture()
    await writeFile(path.join(root, USERS), VIOLATION)
    await hook(root, "post-tool-use.edit", USERS)
    expect(await hook(root, "subagent-stop.compaction")).toMatchObject({ code: 0, stdout: "" })
  })

  test("outside a rulecast project the hook does nothing and creates no state", async () => {
    const root = await createProject({ [USERS]: VIOLATION })
    expect(await hook(root, "post-tool-use.edit", USERS)).toMatchObject({ code: 0, stdout: "", stderr: "" })
    expect(existsSync(stateDirFor(root))).toBe(false)
  })

  test("files outside the project are ignored", async () => {
    const root = await createFixture()
    const payload = claudeCodePayload("post-tool-use.edit", { root, sessionId: "s1" })
    payload.tool_input = { file_path: "/elsewhere/app/services/users.py" }
    expect(await runCli(root, ["hook", "claude-code"], JSON.stringify(payload))).toMatchObject({ code: 0, stdout: "" })
  })

  test("bad input and unknown adapters fail open", async () => {
    const root = await createFixture()
    const garbage = await runCli(root, ["hook", "claude-code"], "not json")
    expect(garbage.code).toBe(0)
    expect(garbage.stderr).toContain("could not read hook input")
    const unknown = await runCli(root, ["hook", "cursor"], "{}")
    expect(unknown.code).toBe(0)
    expect(unknown.stderr).toContain('unknown hook adapter "cursor"')
  })

  test("a cache home that cannot be created fails open", async () => {
    const root = await createFixture()
    // A path under a regular file can never become a directory, on any platform.
    await writeFile(path.join(root, "not-a-dir"), "")
    const env = { ...testEnv, RULECAST_HOME: path.join(root, "not-a-dir", "home") }
    const payload = claudeCodePayload("post-tool-use.read.complete", { root, file: USERS, sessionId: "s1" })
    const result = await runCli(root, ["hook", "claude-code"], JSON.stringify(payload), env)
    expect(result.code).toBe(0)
    expect(result.stdout).toBe("")
    expect(result.stderr).toMatch(/^rulecast: .*ENOTDIR/)
  })
})

describe("rulecast hook warm-up", () => {
  const schema = z.object({}).strict()
  /** Never finishes a run, and has warm-up work. */
  const slow: Detector<z.infer<typeof schema>> = {
    kind: "slow",
    schema,
    captures: () => [],
    events: () => ["edit", "verify"],
    run: () => new Promise(() => {}),
    warm: async () => {},
  }
  const registry = createRegistry([...builtinDetectors, slow])
  const slowProject = () =>
    createRepo({
      ...fixtureFiles,
      ".rulecast-config.yaml": localConfig(
        [
          ...fixtureRules,
          { id: "slow/rule", name: "Slow", files: "^app/.*\\.py$", detect: { slow: {} }, message: "m" },
        ],
        { timeouts: { edit_deadline_ms: 20 } },
      ),
    })

  async function run(root: string, name: string, withRegistry = registry, file?: string) {
    const { io, output } = captureIo(root, JSON.stringify(claudeCodePayload(name, { root, file, sessionId: "s1" })))
    expect(await hookCommand(["claude-code"], withRegistry, io)).toBe(0)
    return output
  }

  test("session start warms detectors that have warm-up work", async () => {
    const root = await slowProject()
    expect((await run(root, "session-start.startup")).warmed).toEqual([{ root, kinds: ["slow"] }])
  })

  test("a detector that missed the edit deadline is warmed in the background", async () => {
    const root = await slowProject()
    expect((await run(root, "post-tool-use.edit", registry, USERS)).warmed).toEqual([{ root, kinds: ["slow"] }])
  })

  test("without warm-up work nothing is started", async () => {
    const root = await createFixture()
    expect((await run(root, "session-start.startup", createRegistry([...builtinDetectors]))).warmed).toEqual([])
  })
})

describe("Codex pre-write batch routing", () => {
  test("a protected second file in a nested config denies the whole tool without writing either file", async () => {
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([]),
      "nested/.rulecast-config.yaml": localConfig([
        {
          id: "generated",
          name: "Generated",
          files: "^protected\\.ts$",
          detect: { path: {} },
          refuse_write: true,
          message: "Generated file must not be edited.",
        },
      ]),
      "first.ts": "original first\n",
      "nested/protected.ts": "original second\n",
    })
    const command = [
      "*** Begin Patch",
      "*** Update File: first.ts",
      "@@",
      "-original first",
      "+new first",
      "*** Update File: nested/protected.ts",
      "@@",
      "-original second",
      "+new second",
      "*** End Patch",
    ].join("\n")
    const result = await runCli(
      root,
      ["hook", "codex"],
      JSON.stringify({
        cwd: root,
        session_id: "codex-batch",
        hook_event_name: "PreToolUse",
        tool_name: "apply_patch",
        tool_use_id: "patch",
        tool_input: { command },
      }),
    )
    expect(result).toMatchObject({ code: 0, stderr: "" })
    expect(JSON.parse(result.stdout).hookSpecificOutput).toMatchObject({
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: expect.stringContaining("Generated file"),
    })
    expect(await readFile(path.join(root, "first.ts"), "utf8")).toBe("original first\n")
    expect(await readFile(path.join(root, "nested/protected.ts"), "utf8")).toBe("original second\n")
  })
})

describe("Pi model-context statistics", () => {
  test("counts model-visible read context and refusal reasons", async () => {
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([
        {
          id: "generated",
          name: "Generated",
          files: "^protected\\.ts$",
          detect: { path: {} },
          refuse_write: true,
          message: "Do not edit generated files.",
          context: ["@conventions.md#generated"],
        },
        {
          id: "generated-context",
          name: "Generated context",
          files: "^protected\\.ts$",
          stages: ["touch"],
          context: ["@conventions.md#generated"],
        },
      ]),
      "conventions.md": "# Conventions\n## Generated\nChange the source instead.\n",
      "protected.ts": "original\n",
    })
    const invoke = (event: string, extra: object) =>
      runCli(
        root,
        ["hook", "pi"],
        JSON.stringify({
          cwd: root,
          sessionId: "pi-stats",
          event,
          ...extra,
        }),
      )
    const read = JSON.parse(
      (
        await invoke("tool_result", {
          toolName: "read",
          input: { path: "protected.ts" },
          content: [{ type: "text" }],
          isError: false,
        })
      ).stdout,
    )
    expect(read.context).toContain("Change the source instead.")
    const refused = JSON.parse(
      (
        await invoke("tool_call", {
          toolName: "write",
          input: { path: "protected.ts", content: "changed\n" },
        })
      ).stdout,
    )
    expect(refused.block).toBe(true)
    expect(refused.reason).toContain("Do not edit generated files.")
    const stats = JSON.parse((await runCli(root, ["stats", "--format", "json"])).stdout)
    expect(stats.injected.events).toBe(2)
    expect(stats.injected.byEvent.read).toBeGreaterThan(0)
    expect(stats.injected.byEvent.refused).toBeGreaterThan(0)
  })
})
