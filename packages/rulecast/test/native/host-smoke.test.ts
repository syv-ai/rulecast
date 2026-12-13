import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { piProvider } from "../../src/detectors/llm/providers/pi"
import { localConfig } from "../helpers/config"
import { backend, result } from "./backend"
import { install, interactive, models, piEntry, run, sandbox } from "./runtime"

const enabled = process.env.RULECAST_NATIVE_SMOKE === "1"
const selected = process.env.RULECAST_NATIVE_HOST || "all"
const piFlags = ["--offline", "--no-session", "--no-mcp", "--provider", "native-smoke", "--model", "smoke"]

describe.skipIf(!enabled)("unpaid published native hosts with installed Rulecast", () => {
  test.skipIf(selected === "pi")("Codex 0.177.4 public prerequisite", async () => {
    const box = await sandbox()
    try {
      const executable = process.env.RULECAST_NATIVE_CODEX || "codex"
      const version = await run(executable, ["--version"], box)
      expect(version.code, version.stderr).toBe(0)
      expect(
        version.stdout.trim(),
        "Required published Codex 0.177.4; set RULECAST_NATIVE_CODEX to that executable, never a launcher. Native hook approval/patch/thread ownership remain UNVERIFIED until this prerequisite and ordinary /hooks review succeed.",
      ).toBe("codex-cli 0.177.4")
      console.info(`Native prerequisite: ${version.stdout.trim()}`)
      throw new Error(
        "UNVERIFIED: Codex ordinary interactive /hooks approval, native exec patch refusal and thread ownership still require a TUI-driven scenario; prerequisite success alone is not bridge validation",
      )
    } finally {
      await box.close()
    }
  })

  test.skipIf(selected === "codex").each(["print", "rpc", "interactive"])(
    "Pi %s executes native tools, refuses whole calls, delivers failed-shell findings and fixes before settlement",
    async (mode) => {
      const box = await sandbox()
      let step = 0
      const server = await backend(async (request) => {
        const text = JSON.stringify(request.messages)
        if (step === 0) {
          expect(text).toContain("rulecast-add-rule")
          step++
          return { tool: "read", args: { path: "source.ts" }, id: "readsource" }
        }
        if (step === 1 && result(request, "readsource")) {
          expect(JSON.stringify(result(request, "readsource"))).toContain("first")
          expect(JSON.stringify(result(request, "readsource"))).toContain("NATIVE_CONTEXT_FROM_RULECAST")
          step++
          return { tool: "write", args: { path: "write.ts", content: "forbidden\n" }, id: "denywrite" }
        }
        if (step === 2 && result(request, "denywrite")) {
          expect(JSON.stringify(result(request, "denywrite"))).toMatch(/forbidden|Forbidden/)
          expect(await readFile(path.join(box.cwd, "write.ts"), "utf8")).toBe("first\nsecond\n")
          step++
          return {
            tool: "edit",
            args: {
              path: "source.ts",
              edits: [
                { oldText: "first\n", newText: "changed\n" },
                { oldText: "second\n", newText: "forbidden\n" },
              ],
            },
            id: "denyedit",
          }
        }
        if (step === 3 && result(request, "denyedit")) {
          expect(JSON.stringify(result(request, "denyedit"))).toMatch(/forbidden|Forbidden/)
          expect(await readFile(path.join(box.cwd, "source.ts"), "utf8")).toBe("first\nsecond\n")
          step++
          return { tool: "bash", args: { command: "printf 'forbidden\\n' > failed.ts; exit 7" }, id: "failedshell" }
        }
        if (step === 4 && result(request, "failedshell")) {
          expect(JSON.stringify(result(request, "failedshell"))).toMatch(/7|non.zero/)
          expect(JSON.stringify(result(request, "failedshell"))).toContain("failed-mutation")
          expect(await readFile(path.join(box.cwd, "failed.ts"), "utf8")).toBe("forbidden\n")
          step++
          return {
            tool: "bash",
            args: {
              command:
                "printf 'clean\\n' > source.ts; printf 'clean\\n' > failed.ts; printf 'settlement-bad\\n' > settle.ts",
            },
            id: "preparestop",
          }
        }
        if (step === 5 && result(request, "preparestop")) {
          step++
          return { text: "Attempting settlement before the required final correction." }
        }
        if (step === 6) {
          expect(text).toContain("settle-required")
          expect(await readFile(path.join(box.cwd, "settle.ts"), "utf8")).toBe("settlement-bad\n")
          step++
          return { tool: "bash", args: { command: "printf 'clean\\n' > settle.ts" }, id: "fixstop" }
        }
        if (step === 7 && result(request, "fixstop")) {
          expect(await readFile(path.join(box.cwd, "settle.ts"), "utf8")).toBe("clean\n")
          step++
          return { text: "NATIVE_SMOKE_SETTLED" }
        }
        throw new Error(`Native script cannot advance without observed tool result at step ${step}: ${text}`)
      })
      try {
        const entry = await piEntry(box)
        await models(box, server.url)
        await writeFile(
          path.join(box.cwd, ".rulecast-config.yaml"),
          localConfig([
            {
              id: "no-forbidden",
              name: "No forbidden text",
              files: "^(source|write)\\.ts$",
              detect: { regex: { pattern: "forbidden" } },
              refuse_write: true,
              message: "Forbidden insertion.",
            },
            {
              id: "settle-required",
              name: "Settlement correction",
              files: "^settle\\.ts$",
              stages: ["verify"],
              detect: { regex: { pattern: "settlement-bad" } },
              message: "Fix before settlement.",
            },
            {
              id: "failed-mutation",
              name: "Failed mutation",
              files: "^failed\\.ts$",
              detect: { regex: { pattern: "forbidden" } },
              message: "Failed commands still need checking.",
            },
            {
              id: "read-context",
              name: "Read context",
              files: "^source\\.ts$",
              stages: ["touch"],
              context: ["@CONVENTIONS.md"],
            },
          ]),
        )
        await writeFile(
          path.join(box.cwd, "CONVENTIONS.md"),
          "# Synthetic conventions\n\nNATIVE_CONTEXT_FROM_RULECAST\n",
        )
        await writeFile(path.join(box.cwd, "failed.ts"), "clean\n")
        await writeFile(path.join(box.cwd, "source.ts"), "first\nsecond\n")
        await writeFile(path.join(box.cwd, "write.ts"), "first\nsecond\n")
        await install(box, "pi", mode === "interactive" ? "shared" : "personal")
        const prompt =
          "Developer approves exercising the installed Rulecast bridge against these synthetic fixtures. Use ordinary native read/write/edit/bash tools and fix all findings before settling."
        const args =
          mode === "print"
            ? [entry, ...piFlags, "--print", "--mode", "json", prompt]
            : [entry, ...piFlags, "--mode", "rpc"]
        const input = mode === "rpc" ? `${JSON.stringify({ id: "smoke", type: "prompt", message: prompt })}\n` : ""
        if (mode === "interactive") {
          await mkdir(path.join(box.cwd, ".pi/extensions"), { recursive: true })
          await writeFile(
            path.join(box.cwd, ".pi/extensions/settlement-observer.ts"),
            'export default function(pi) { pi.on("agent_settled", (_event, ctx) => { ctx.ui.notify("NATIVE_HOST_SETTLED", "info") }) }',
          )
        }
        const capture =
          mode === "interactive"
            ? await interactive(
                box,
                [process.execPath, entry, ...piFlags],
                [
                  { wait: "Trust", send: "\r" },
                  { wait: "rulecast.ts", send: `${prompt}\r`, delay: 1 },
                ],
                "NATIVE_HOST_SETTLED",
              )
            : undefined
        const output = capture
          ? { code: 0, stdout: capture.transcript, stderr: "" }
          : await run(process.execPath, args, box, input, 60_000, mode === "rpc")
        server.assertHealthy()
        expect(output.code, output.stderr + output.stdout).toBe(0)
        expect(step, output.stderr + output.stdout).toBe(8)
        expect(output.stdout).toContain("NATIVE_SMOKE_SETTLED")
        if (mode !== "interactive") expect(output.stdout).toContain('"type":"agent_settled"')
        expect(await readFile(path.join(box.cwd, "source.ts"), "utf8")).toBe("clean\n")
        expect(await readFile(path.join(box.cwd, "settle.ts"), "utf8")).toBe("clean\n")
        console.info(
          `VERIFIED Pi ${mode}: installed bridge, workflow discovery, whole write/edit refusal, failed-shell delivery, settlement continuation and actual fix; ${server.requests.length} native requests`,
        )
      } finally {
        await server.close()
        await box.close()
      }
    },
    90_000,
  )

  test.skipIf(selected === "codex")(
    "Pi keeps refusing a previously denied insertion on the same file",
    async () => {
      const box = await sandbox()
      let step = 0
      const server = await backend(async (request) => {
        if (step === 0) {
          step++
          return { tool: "write", args: { path: "source.ts", content: "forbidden\n" }, id: "firstdenial" }
        }
        if (step === 1 && result(request, "firstdenial")) {
          expect(await readFile(path.join(box.cwd, "source.ts"), "utf8")).toBe("first\nsecond\n")
          step++
          return {
            tool: "edit",
            args: {
              path: "source.ts",
              edits: [
                { oldText: "first\n", newText: "changed\n" },
                { oldText: "second\n", newText: "forbidden\n" },
              ],
            },
            id: "repeatdenial",
          }
        }
        if (step === 2 && result(request, "repeatdenial")) {
          expect(
            await readFile(path.join(box.cwd, "source.ts"), "utf8"),
            "A prior denial must not suppress a later guard or allow any part of the batch to mutate",
          ).toBe("first\nsecond\n")
          step++
          return { text: "REPEATED_REFUSAL_SETTLED" }
        }
        throw new Error(`Missing native result at repeated-refusal step ${step}`)
      })
      try {
        const entry = await piEntry(box)
        await models(box, server.url)
        await writeFile(path.join(box.cwd, "source.ts"), "first\nsecond\n")
        await writeFile(
          path.join(box.cwd, ".rulecast-config.yaml"),
          localConfig([
            {
              id: "no-forbidden",
              name: "No forbidden text",
              files: "[.]ts$",
              detect: { regex: { pattern: "forbidden" } },
              refuse_write: true,
              message: "Forbidden insertion.",
            },
          ]),
        )
        await install(box, "pi", "personal")
        const output = await run(
          process.execPath,
          [
            entry,
            ...piFlags,
            "--print",
            "--mode",
            "json",
            "Exercise repeated guarded mutation only on synthetic source.ts.",
          ],
          box,
        )
        server.assertHealthy()
        expect(output.code, output.stderr).toBe(0)
        expect(step).toBe(3)
      } finally {
        await server.close()
        await box.close()
      }
    },
    45_000,
  )

  test.skipIf(selected === "codex")(
    "Pi discovers setup/add-rule workflows and writes approved configuration through native tools",
    async () => {
      const box = await sandbox()
      let step = 0
      let addRule = ""
      const approved = localConfig([
        {
          id: "approved-rule",
          name: "Approved synthetic rule",
          stages: ["touch"],
          files: "[.]ts$",
          message: "Approved by synthetic developer",
        },
      ])
      const server = await backend((request) => {
        const text = JSON.stringify(request.messages)
        if (step === 0) {
          expect(text).toContain("Developer approval: configure Rulecast and add the synthetic rule")
          const system = request.messages?.find((message) => message.role === "system")?.content
          expect(typeof system).toBe("string")
          const location = (name: string) =>
            new RegExp(`<name>${name}</name>[\\s\\S]*?<location>([^<]+)</location>`).exec(system as string)?.[1]
          const setup = location("rulecast-setup")
          addRule = location("rulecast-add-rule") || ""
          expect(
            setup,
            "UNVERIFIED: native Pi did not discover installed setup skill; inspect native startup skill warnings (published 1.10.0 rejects unquoted description colons)",
          ).toBeTruthy()
          expect(addRule).toBeTruthy()
          step++
          return { tool: "read", args: { path: setup! }, id: "loadsetup" }
        }
        if (step === 1 && result(request, "loadsetup")) {
          expect(JSON.stringify(result(request, "loadsetup"))).toMatch(/approv/i)
          step++
          return { tool: "read", args: { path: addRule }, id: "loadaddrule" }
        }
        if (step === 2 && result(request, "loadaddrule")) {
          expect(JSON.stringify(result(request, "loadaddrule"))).toMatch(/approv/i)
          step++
          return { tool: "write", args: { path: ".rulecast-config.yaml", content: approved }, id: "approvedwrite" }
        }
        if (step === 3 && result(request, "approvedwrite")) {
          step++
          return { text: "APPROVED_WORKFLOW_SETTLED" }
        }
        throw new Error(`Workflow cannot advance without observed native result at ${step}`)
      })
      try {
        const entry = await piEntry(box)
        await models(box, server.url)
        await writeFile(path.join(box.cwd, ".rulecast-config.yaml"), "repos: []\n")
        await install(box, "pi", "personal")
        const output = await run(
          process.execPath,
          [
            entry,
            ...piFlags,
            "--print",
            "--mode",
            "json",
            "Developer approval: configure Rulecast and add the synthetic rule. Read the installed setup and add-rule workflows before writing the approved local configuration. No model judging is approved.",
          ],
          box,
          "",
          30_000,
        )
        server.assertHealthy()
        expect(output.code, output.stderr).toBe(0)
        expect(step).toBe(4)
        expect(await readFile(path.join(box.cwd, ".rulecast-config.yaml"), "utf8")).toBe(approved)
        console.info("VERIFIED Pi native workflow discovery, skill reads and developer-approved configuration write")
      } finally {
        await server.close()
        await box.close()
      }
    },
    45_000,
  )

  test.skipIf(selected === "codex")(
    "Pi public provider judges through native runtime without tools or inherited discovery",
    async () => {
      const box = await sandbox()
      const sentinel = "PRIVATE_SYNTHETIC_DISCOVERY_SENTINEL"
      const extensionMarker = path.join(box.root, "forbidden-extension-executed")
      const server = await backend((request) => {
        expect(request.tools ?? []).toHaveLength(0)
        expect(JSON.stringify(request)).not.toContain(sentinel)
        return { text: JSON.stringify({ findings: [{ rule: "smoke-rule", line: 1, reason: "Synthetic finding" }] }) }
      })
      try {
        await piEntry(box)
        await models(box, server.url)
        await mkdir(path.join(box.env.PI_CODING_AGENT_DIR!, "extensions"))
        await writeFile(
          path.join(box.env.PI_CODING_AGENT_DIR!, "extensions/sentinel.ts"),
          `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(extensionMarker)}, ${JSON.stringify(sentinel)}); export default function() {}`,
        )
        await writeFile(path.join(box.env.PI_CODING_AGENT_DIR!, "AGENTS.md"), sentinel)
        await writeFile(path.join(box.cwd, "AGENTS.md"), sentinel)
        await writeFile(path.join(box.env.PI_CODING_AGENT_DIR!, "SYSTEM.md"), sentinel)
        await writeFile(path.join(box.env.PI_CODING_AGENT_DIR!, "APPEND_SYSTEM.md"), sentinel)
        const findings = await piProvider.ask({
          model: "native-smoke/smoke",
          prompt: "Check synthetic source only.",
          settings: {
            provider: "pi",
            model: "native-smoke/smoke",
            baseUrl: null,
            apiKeyEnv: "UNUSED_SYNTHETIC_KEY",
            maxFilesPerVerify: 1,
          },
          env: box.env,
          cwd: box.cwd,
          signal: AbortSignal.timeout(30_000),
        })
        server.assertHealthy()
        expect(findings).toMatchObject([{ rule: "smoke-rule", line: 1 }])
        expect(server.requests).toHaveLength(1)
        expect(existsSync(extensionMarker), "Native judging must never execute inherited extensions").toBe(false)
        console.info(
          "VERIFIED Pi public provider: actual native runtime, loopback-only inference, no tools, no inherited context",
        )
      } finally {
        await server.close()
        await box.close()
      }
    },
    45_000,
  )
})
