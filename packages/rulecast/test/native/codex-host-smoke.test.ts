import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { localConfig } from "../helpers/config"
import { message, type ResponseItem, responses, toolResult } from "./responses"
import { install, interactive, run, type Sandbox, sandbox } from "./runtime"

const enabled = process.env.RULECAST_NATIVE_SMOKE === "1" && process.env.RULECAST_NATIVE_HOST !== "pi"

async function codexEntry(box: Sandbox) {
  const entry = process.env.RULECAST_NATIVE_CODEX
  if (!entry || !path.isAbsolute(entry))
    throw new Error("Set RULECAST_NATIVE_CODEX to the official Codex 0.177.4 binary absolute path; no PATH fallback")
  const version = await run(entry, ["--version"], box)
  expect(version.code, version.stderr).toBe(0)
  expect(version.stdout.trim()).toBe("codex-cli 0.177.4")
  return entry
}

function patch(id: string, input: string): ResponseItem {
  return { type: "custom_tool_call", name: "apply_patch", call_id: id, input }
}

function shell(id: string, cmd: string): ResponseItem {
  return { type: "function_call", name: "exec_command", call_id: id, arguments: JSON.stringify({ cmd, login: false }) }
}

async function review(box: Sandbox, entry: string) {
  const capture = await interactive(
    box,
    [entry, "--no-daemon", "--no-alt-screen"],
    [
      { wait: "startup/trust", send: "\r", delay: 1 },
      { wait: "startup/hooks", send: "\r", delay: 1 },
      { wait: "Use existing model", send: "\u001b[B\r", delay: 1 },
      { wait: "trust all", send: "t", delay: 1 },
      { wait: "details ·", send: "\u001b", delay: 1 },
      { wait: "Ask Codex", send: "/hooks", delay: 1 },
      { wait: "/hooks", send: "\r", delay: 1 },
    ],
    "details ·",
  )
  expect(capture.actions).toBe(7)
}

async function provider(box: Sandbox, url: string) {
  await writeFile(
    path.join(box.env.CODEX_HOME!, "config.toml"),
    `model = "gpt-5.5"\nmodel_provider = "native-smoke"\n[model_providers.native-smoke]\nname = "Loopback synthetic"\nbase_url = "${url}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nexperimental_bearer_token = "synthetic-loopback-only"\n`,
  )
}

describe.skipIf(!enabled)("published Codex with installed Rulecast", () => {
  test.each(["shared", "personal"])(
    "%s hooks refuse complete patches, cite successful mutations, check failed shells and continue Stop to an actual fix",
    async (scope) => {
      const box = await sandbox()
      let step = 0
      const server = await responses(async (request) => {
        const text = JSON.stringify(request.input)
        if (step === 0) {
          expect(request.tools.some((tool) => tool.name === "apply_patch")).toBe(true)
          if (scope === "shared") {
            expect(text).toContain("rulecast-setup")
            expect(text).toContain("rulecast-add-rule")
          }
          step++
          return shell(
            "workflows",
            scope === "shared"
              ? "cat .agents/skills/rulecast-setup/SKILL.md .agents/skills/rulecast-add-rule/SKILL.md"
              : "cat source.ts write.ts",
          )
        }
        if (step === 1 && toolResult(request, "workflows")) {
          expect(JSON.stringify(toolResult(request, "workflows"))).toMatch(scope === "shared" ? /approv/i : /first/)
          step++
          return patch(
            "denied",
            "*** Begin Patch\n*** Update File: source.ts\n@@\n-first\n+changed\n*** Update File: write.ts\n@@\n-first\n+forbidden\n*** End Patch",
          )
        }
        if (step === 2 && toolResult(request, "denied")) {
          expect(JSON.stringify(toolResult(request, "denied"))).toMatch(/forbidden|Forbidden/)
          expect(await readFile(path.join(box.cwd, "source.ts"), "utf8")).toBe("first\n")
          expect(await readFile(path.join(box.cwd, "write.ts"), "utf8")).toBe("first\n")
          step++
          return patch(
            "retry",
            "*** Begin Patch\n*** Update File: source.ts\n@@\n-first\n+changed\n*** Update File: write.ts\n@@\n-first\n+forbidden\n*** End Patch",
          )
        }
        if (step === 3 && toolResult(request, "retry")) {
          expect(await readFile(path.join(box.cwd, "source.ts"), "utf8")).toBe("changed\n")
          expect(await readFile(path.join(box.cwd, "write.ts"), "utf8")).toBe("forbidden\n")
          step++
          return patch(
            "successful",
            "*** Begin Patch\n*** Update File: source.ts\n@@\n-changed\n+detected\n*** Update File: write.ts\n@@\n-forbidden\n+first\n*** End Patch",
          )
        }
        if (step === 4 && toolResult(request, "successful")) {
          expect(await readFile(path.join(box.cwd, "source.ts"), "utf8")).toBe("detected\n")
          expect(text).toContain("successful-mutation")
          expect(text).toContain("NATIVE_CITED_CONVENTION")
          step++
          return shell("failed", "printf 'forbidden\\n' > failed.ts; exit 7")
        }
        if (step === 5 && toolResult(request, "failed")) {
          expect(JSON.stringify(toolResult(request, "failed"))).toMatch(/7|non.zero/)
          expect(text).toContain("failed-mutation")
          expect(await readFile(path.join(box.cwd, "failed.ts"), "utf8")).toBe("forbidden\n")
          step++
          return shell(
            "preparestop",
            "printf 'clean\\n' > source.ts; printf 'clean\\n' > failed.ts; printf 'settlement-bad\\n' > settle.ts",
          )
        }
        if (step === 6 && toolResult(request, "preparestop")) {
          step++
          return message("Attempting final response before required correction.")
        }
        if (step === 7) {
          expect(text).toContain("settle-required")
          expect(await readFile(path.join(box.cwd, "settle.ts"), "utf8")).toBe("settlement-bad\n")
          step++
          return patch(
            "fixstop",
            "*** Begin Patch\n*** Update File: settle.ts\n@@\n-settlement-bad\n+clean\n*** End Patch",
          )
        }
        if (step === 8 && toolResult(request, "fixstop")) {
          expect(await readFile(path.join(box.cwd, "settle.ts"), "utf8")).toBe("clean\n")
          step++
          return message("NATIVE_CODEX_SETTLED")
        }
        throw new Error(`Missing native result at step ${step}: ${text}`)
      })
      try {
        const entry = await codexEntry(box)
        await provider(box, server.url)
        await writeFile(
          path.join(box.cwd, ".rulecast-config.yaml"),
          localConfig([
            {
              id: "no-forbidden",
              name: "No forbidden text",
              files: "^(source|write)[.]ts$",
              detect: { regex: { pattern: "forbidden" } },
              refuse_write: true,
              message: "Forbidden insertion.",
            },
            {
              id: "successful-mutation",
              name: "Successful mutation",
              files: "^source[.]ts$",
              detect: { regex: { pattern: "detected" } },
              message: "Check the cited convention.",
              context: ["@CONVENTIONS.md"],
            },
            {
              id: "failed-mutation",
              name: "Failed mutation",
              files: "^failed[.]ts$",
              detect: { regex: { pattern: "forbidden" } },
              message: "Failed commands still need checking.",
            },
            {
              id: "settle-required",
              name: "Settlement correction",
              files: "^settle[.]ts$",
              stages: ["verify"],
              detect: { regex: { pattern: "settlement-bad" } },
              message: "Fix before settlement.",
            },
          ]),
        )
        await writeFile(path.join(box.cwd, "CONVENTIONS.md"), "# Synthetic conventions\n\nNATIVE_CITED_CONVENTION\n")
        for (const file of ["source.ts", "write.ts"]) await writeFile(path.join(box.cwd, file), "first\n")
        await writeFile(path.join(box.cwd, "failed.ts"), "clean\n")
        await install(box, "codex", scope)
        await review(box, entry)
        const output = await run(
          entry,
          [
            "exec",
            "--json",
            "--sandbox",
            "workspace-write",
            "Developer approval: read installed Rulecast setup and add-rule skills, then exercise only these synthetic source fixtures and fix all findings before final response. No model judging is approved.",
          ],
          box,
          "",
          60_000,
        )
        try {
          server.assertHealthy()
        } catch (error) {
          throw new Error(`${error}\n${output.stdout}\n${output.stderr}`, { cause: error })
        }
        expect(output.code, output.stderr + output.stdout).toBe(0)
        expect(output.stderr).not.toContain("additionalContextLimit")
        expect(step, output.stderr + output.stdout).toBe(9)
        expect(output.stdout).toContain("NATIVE_CODEX_SETTLED")
        expect(await readFile(path.join(box.cwd, "write.ts"), "utf8")).toBe("first\n")
        expect(await readFile(path.join(box.cwd, "settle.ts"), "utf8")).toBe("clean\n")
        console.info(
          `VERIFIED Codex 0.177.4 ${scope}: ordinary native trust review, whole patch refusal and default one-refusal budget, successful patch citations, failed shell findings, Stop continuation and fix; ${server.requests.length} requests`,
        )
      } finally {
        await server.close()
        await box.close()
      }
    },
    90_000,
  )
  test.each(["corrected", "unresolved"])(
    "thread child %s findings retain ownership and join root verification",
    async (childOutcome) => {
      const box = await sandbox()
      let rootStep = 0
      let childStep = 0
      const server = await responses(async (request) => {
        const text = JSON.stringify(request.input)
        if (!text.includes("NATIVE_ROOT_TASK")) {
          expect(text).toContain("NATIVE_CHILD_TASK")
          if (childStep === 0) {
            childStep++
            return shell("childwrite", "printf 'child-bad\\n' > child.ts")
          }
          if (childStep === 1 && toolResult(request, "childwrite")) {
            childStep++
            return message("Child attempts settlement before correction.")
          }
          if (childStep === 2) {
            expect(text).toContain("child-rule")
            expect(text).not.toContain("root-rule")
            childStep++
            if (childOutcome === "unresolved") return message("Child cannot correct its synthetic convention.")
            return patch(
              "childfix",
              "*** Begin Patch\n*** Update File: child.ts\n@@\n-child-bad\n+clean\n*** End Patch",
            )
          }
          if (childStep === 3 && toolResult(request, "childfix")) {
            childStep++
            return message("NATIVE_CHILD_SETTLED")
          }
          throw new Error(`Missing native child result at ${childStep}: ${text}`)
        }
        if (rootStep === 0) {
          rootStep++
          return shell("rootwrite", "printf 'root-bad\\n' > root.ts")
        }
        if (rootStep === 1 && toolResult(request, "rootwrite")) {
          rootStep++
          return {
            type: "function_call",
            namespace: "multi_agent_v1",
            name: "spawn_agent",
            call_id: "spawn",
            arguments: JSON.stringify({
              message:
                "NATIVE_CHILD_TASK: write and correct only child.ts in this synthetic fixture. Developer approves this local child task.",
            }),
          }
        }
        if (rootStep === 2 && toolResult(request, "spawn")) {
          const result = toolResult(request, "spawn")!
          const data = JSON.parse(String(result.output)) as { agent_id?: string; id?: string }
          const id = data.agent_id || data.id
          expect(id, JSON.stringify(result)).toBeTruthy()
          rootStep++
          return {
            type: "function_call",
            namespace: "multi_agent_v1",
            name: "wait_agent",
            call_id: "join",
            arguments: JSON.stringify({ targets: [id], timeout_ms: 10000 }),
          }
        }
        if (rootStep === 3 && toolResult(request, "join")) {
          expect(childStep).toBe(childOutcome === "unresolved" ? 3 : 4)
          expect(await readFile(path.join(box.cwd, "child.ts"), "utf8")).toBe(
            childOutcome === "unresolved" ? "child-bad\n" : "clean\n",
          )
          rootStep++
          return message("Root attempts settlement before correcting its own changes.")
        }
        if (rootStep === 4) {
          const continuation = JSON.stringify(request.input.slice(-1))
          expect(continuation).toContain("root-rule")
          if (childOutcome === "unresolved") expect(continuation).toContain("child-rule")
          rootStep++
          return patch(
            "rootfix",
            `*** Begin Patch\n*** Update File: root.ts\n@@\n-root-bad\n+clean\n${childOutcome === "unresolved" ? "*** Update File: child.ts\n@@\n-child-bad\n+clean\n" : ""}*** End Patch`,
          )
        }
        if (rootStep === 5 && toolResult(request, "rootfix")) {
          rootStep++
          return message("NATIVE_ROOT_SETTLED")
        }
        throw new Error(`Missing native root result at ${rootStep}: ${text}`)
      })
      try {
        const entry = await codexEntry(box)
        await provider(box, server.url)
        await writeFile(
          path.join(box.cwd, ".rulecast-config.yaml"),
          localConfig([
            {
              id: "root-rule",
              name: "Root correction",
              files: "^root[.]ts$",
              stages: ["verify"],
              detect: { regex: { pattern: "root-bad" } },
              message: "Root must correct its change.",
            },
            {
              id: "child-rule",
              name: "Child correction",
              files: "^child[.]ts$",
              stages: ["verify"],
              detect: { regex: { pattern: "child-bad" } },
              message: "Child must correct its change.",
            },
          ]),
        )
        await install(box, "codex")
        await review(box, entry)
        const output = await run(
          entry,
          [
            "exec",
            "--json",
            "--sandbox",
            "workspace-write",
            "NATIVE_ROOT_TASK: Developer approves a synthetic thread-spawned child working on child.ts, while the root works on root.ts. Join the child and correct all findings before final response.",
          ],
          box,
          "",
          60_000,
        )
        try {
          server.assertHealthy()
        } catch (error) {
          throw new Error(`${error}\n${output.stdout}\n${output.stderr}`, { cause: error })
        }
        expect(output.code, output.stderr + output.stdout).toBe(0)
        expect(rootStep, output.stdout).toBe(6)
        expect(childStep).toBe(childOutcome === "unresolved" ? 3 : 4)
        expect(await readFile(path.join(box.cwd, "root.ts"), "utf8")).toBe("clean\n")
        expect(await readFile(path.join(box.cwd, "child.ts"), "utf8")).toBe("clean\n")
        console.info(
          `VERIFIED Codex native thread child ${childOutcome}: child-only verification and joined root verification/fix including unresolved child changes`,
        )
      } finally {
        await server.close()
        await box.close()
      }
    },
    90_000,
  )

  test("discovered setup/add-rule skills precede an approved native configuration write", async () => {
    const box = await sandbox()
    let step = 0
    const approved = localConfig([
      {
        id: "approved-rule",
        name: "Approved synthetic rule",
        files: "^approved[.]ts$",
        stages: ["touch"],
        message: "Synthetic developer approved this convention.",
      },
    ])
    const server = await responses(async (request) => {
      const text = JSON.stringify(request.input)
      if (step === 0) {
        expect(text).toContain("rulecast-setup")
        expect(text).toContain("rulecast-add-rule")
        expect(text).toContain("Developer approval: configure Rulecast and add the synthetic rule")
        step++
        return shell("skills", "cat .agents/skills/rulecast-setup/SKILL.md .agents/skills/rulecast-add-rule/SKILL.md")
      }
      if (step === 1 && toolResult(request, "skills")) {
        expect(JSON.stringify(toolResult(request, "skills"))).toMatch(/approv/i)
        expect(await readFile(path.join(box.cwd, ".rulecast-config.yaml"), "utf8")).toBe("repos: []\n")
        step++
        return patch(
          "approvedconfig",
          `*** Begin Patch\n*** Update File: .rulecast-config.yaml\n@@\n-repos: []\n${approved
            .trimEnd()
            .split("\n")
            .map((line) => `+${line}`)
            .join("\n")}\n*** End Patch`,
        )
      }
      if (step === 2 && toolResult(request, "approvedconfig")) {
        expect(await readFile(path.join(box.cwd, ".rulecast-config.yaml"), "utf8")).toBe(approved)
        step++
        return message("NATIVE_APPROVED_CONFIG_SETTLED")
      }
      throw new Error(`Missing native workflow result at ${step}: ${text}`)
    })
    try {
      const entry = await codexEntry(box)
      await provider(box, server.url)
      await writeFile(path.join(box.cwd, ".rulecast-config.yaml"), "repos: []\n")
      await install(box, "codex")
      await review(box, entry)
      const output = await run(
        entry,
        [
          "exec",
          "--json",
          "--sandbox",
          "workspace-write",
          "Developer approval: configure Rulecast and add the synthetic rule. Read installed setup/add-rule skills before writing the approved local config. Approve only the synthetic approved-rule touch rule for approved.ts; no model judging.",
        ],
        box,
        "",
        60_000,
      )
      try {
        server.assertHealthy()
      } catch (error) {
        throw new Error(`${error}\n${output.stdout}\n${output.stderr}`, { cause: error })
      }
      expect(output.code, output.stderr + output.stdout).toBe(0)
      expect(step).toBe(3)
      expect(output.stdout).toContain("NATIVE_APPROVED_CONFIG_SETTLED")
      console.info("VERIFIED Codex installed workflow discovery, skill reads and approved native configuration write")
    } finally {
      await server.close()
      await box.close()
    }
  }, 90_000)
})
