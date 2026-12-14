import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { describe, expect, test } from "vitest"
import { piEntry, type Sandbox, sandbox } from "./runtime"

const authPath = process.env.RULECAST_NATIVE_PI_AUTH_PATH
const model = process.env.RULECAST_NATIVE_PI_MODEL
const enabled = process.env.RULECAST_PI_PAID_SMOKE === "1"
const worker = fileURLToPath(new URL("./pi-auth-smoke-worker.mjs", import.meta.url))
const terminal = fileURLToPath(new URL("./terminal.py", import.meta.url))

describe.skipIf(!enabled)("paid public Pi SDK modes (not CLI bootstrap)", () => {
  test.each(["print", "rpc", "interactive"])(
    "%s returns the exact synthetic marker and settles successfully without tools",
    async (mode) => {
      if (!authPath || !path.isAbsolute(authPath) || !model) {
        throw new Error("Set absolute RULECAST_NATIVE_PI_AUTH_PATH and an exact RULECAST_NATIVE_PI_MODEL")
      }
      const box = await sandbox()
      try {
        const entry = await piEntry(box)
        const packageRoot = path.resolve(path.dirname(entry), "../..")
        const manifest = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8"))
        const sdk = pathToFileURL(path.resolve(packageRoot, manifest.exports["."].import)).href
        const marker = `PAID_PI_${mode.toUpperCase()}_${randomUUID().replaceAll("-", "")}`
        const summaryPath = path.join(box.root, "summary.json")
        const argv = [process.execPath, worker, sdk, authPath!, model!, mode, marker, summaryPath]
        const output =
          mode === "interactive"
            ? await capture(
                "python3",
                [
                  terminal,
                  JSON.stringify({
                    argv,
                    cwd: box.cwd,
                    timeout: 88,
                    actions: [{ wait: "PAID_SMOKE_SETTLED", send: "\u0004", delay: 0.5 }],
                    until: "PAID_SMOKE_EXIT",
                  }),
                ],
                box,
              )
            : await capture(argv[0]!, argv.slice(1), box, mode === "rpc" ? marker : undefined)
        const summary = JSON.parse(await readFile(summaryPath, "utf8").catch(() => '{"failure":"no summary"}'))
        console.info(`Pi paid SDK smoke: ${JSON.stringify(summary)}`)
        expect(output.code, `${mode} runner exit status; raw output suppressed`).toBe(0)
        expect(summary).toMatchObject({
          mode,
          model,
          responseModel: model,
          requests: 1,
          settled: true,
          aborted: false,
          forbidden: false,
          idle: true,
          finalMarker: true,
          stopReason: "stop",
          assistantError: false,
        })
        expect(summary.failure).toBeUndefined()
        if (mode === "print") {
          expect(output.stdout.includes(marker), "Official print output must include the final marker").toBe(true)
        } else if (mode === "rpc") {
          const events = output.stdout
            .trim()
            .split("\n")
            .map((line) => parseModeOutput(line))
          expect(events.some((event) => event.type === "response" && event.command === "prompt" && event.success)).toBe(
            true,
          )
          expect(events.some((event) => event.type === "agent_settled" && !event.aborted)).toBe(true)
          expect(
            events.some(
              (event) =>
                event.type === "message_end" &&
                event.message.role === "assistant" &&
                event.message.content.some(
                  (block: { type: string; text?: string }) => block.type === "text" && block.text?.trim() === marker,
                ),
            ),
          ).toBe(true)
        } else {
          const result = parseModeOutput(output.stdout)
          expect(result.status).toBe("observed")
          expect(result.actions).toBe(1)
          expect(result.code).toBe(0)
          expect(result.transcript.includes(marker), "Official PTY rendering must include the final marker").toBe(true)
        }
      } finally {
        await box.close()
      }
    },
    95_000,
  )
})

function parseModeOutput(output: string) {
  try {
    return JSON.parse(output)
  } catch {
    throw new Error("Official SDK mode returned malformed output; raw output suppressed")
  }
}

function capture(command: string, args: string[], box: Sandbox, rpcMarker?: string) {
  return new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
    const child = spawn(command, args, { cwd: box.cwd, env: box.env, stdio: "pipe", detached: true })
    let stdout = ""
    let stderr = ""
    let timedOut = false
    const kill = () => {
      try {
        process.kill(-child.pid!, "SIGKILL")
      } catch {}
    }
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGTERM")
      setTimeout(kill, 200).unref()
    }, 89_000)
    child.stdout.on("data", (data) => {
      stdout += data
      if (stdout.length > 4_000_000) kill()
    })
    child.stderr.on("data", (data) => {
      stderr += data
      if (stderr.length > 4_000_000) kill()
      if (rpcMarker && stderr.includes("PAID_SMOKE_SETTLED")) child.stdin.end()
    })
    child.stdin.on("error", () => {})
    child.on("error", () => {
      clearTimeout(timer)
      kill()
      reject(new Error("Paid SDK smoke subprocess could not start; raw output suppressed"))
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      kill()
      if (timedOut) reject(new Error("Paid SDK smoke exceeded 90 seconds; not retried; raw output suppressed"))
      else resolve({ code, stdout })
    })
    if (rpcMarker) {
      child.stdin.write(
        `${JSON.stringify({ id: "paid-smoke", type: "prompt", message: `Reply with exactly ${rpcMarker} and nothing else. Do not use tools.` })}\n`,
      )
    } else {
      child.stdin.end()
    }
  })
}
