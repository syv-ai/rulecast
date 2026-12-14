import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { commandPath } from "../../../core/which"
import { runCli } from "./cli"
import { type LlmFinding, type LlmProvider, type LlmRequest, LlmUnavailableError, responseSchema } from "./types"

const CODEX_SCHEMA = {
  type: "object",
  properties: {
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          rule: { type: "string" },
          line: { type: "integer" },
          reason: { type: "string" },
        },
        required: ["rule", "line", "reason"],
        additionalProperties: false,
      },
    },
  },
  required: ["findings"],
  additionalProperties: false,
} as const

export const codexProvider: LlmProvider = {
  name: "codex",
  async ask(request: LlmRequest): Promise<LlmFinding[]> {
    if (
      !request.model ||
      /\s/.test(request.model) ||
      request.model === "haiku" ||
      request.model === "sonnet" ||
      request.model === "opus" ||
      request.model === "fable"
    ) {
      throw new LlmUnavailableError("Codex judging requires an exact native Codex model ID; aliases are not supported")
    }
    const executable = await resolveCodex(request.env, request.signal)
    const cwd = await mkdtemp(path.join(tmpdir(), "rulecast-codex-"))
    try {
      const schemaPath = path.join(cwd, "schema.json")
      const outputPath = path.join(cwd, "result.json")
      await writeFile(schemaPath, JSON.stringify(CODEX_SCHEMA), { mode: 0o600 })
      const result = await runCli(
        executable,
        [
          "exec",
          "--ephemeral",
          "--json",
          "--sandbox",
          "read-only",
          "-c",
          "approval_policy=never",
          "--skip-git-repo-check",
          "--ignore-user-config",
          "--model",
          request.model,
          "--output-schema",
          schemaPath,
          "--output-last-message",
          outputPath,
          "-",
        ],
        {
          cwd,
          input: request.prompt,
          env: nativeEnvironment(request.env),
          signal: request.signal,
          killAfterAbortMs: 200,
        },
      )
      const events = result.stdout.split(/\r?\n/).filter(Boolean).map(parseEvent)
      if (result.code !== 0) {
        const types = events.flatMap((event) => (typeof event?.type === "string" ? [event.type] : []))
        throw new Error(`Codex judge failed (exit ${result.code}; events: ${types.join(", ") || "none"})`)
      }
      if (!events.some((event) => event?.type === "turn.completed"))
        throw new Error("Codex judge did not complete successfully")
      let answer: unknown
      try {
        answer = JSON.parse(await readFile(outputPath, "utf8"))
      } catch {
        throw new Error("Codex judge returned no valid structured findings")
      }
      return responseSchema.parse(answer).findings
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  },
  async available({ env, cwd, signal }) {
    try {
      const executable = await resolveCodex(env, signal)
      const version = await runCli(executable, ["--version"], {
        cwd: tmpdir(),
        input: "",
        env: nativeEnvironment(env),
        signal,
      })
      if (version.code !== 0 || !supportedVersion(version.stdout)) {
        return { ok: false, detail: "Codex CLI 0.177.4 or newer is required" }
      }
      const login = await runCli(executable, ["login", "status"], {
        cwd,
        input: "",
        env: nativeEnvironment(env),
        signal,
      })
      return login.code === 0
        ? { ok: true, detail: `${executable} (native login available)` }
        : { ok: false, detail: "Codex CLI is not logged in; authenticate with `codex login`" }
    } catch (error) {
      signal.throwIfAborted()
      return { ok: false, detail: error instanceof Error ? error.message : String(error) }
    }
  },
}

async function resolveCodex(env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string> {
  const override = env.RULECAST_CODEX_CLI
  if (override && !path.isAbsolute(override)) {
    throw new LlmUnavailableError("RULECAST_CODEX_CLI must name an absolute Codex CLI path")
  }
  const executable = override ?? (await commandPath("codex", signal, env.PATH ?? ""))
  if (!executable) throw new LlmUnavailableError("Codex CLI is not installed")
  const version = await runCli(executable, ["--version"], {
    cwd: tmpdir(),
    input: "",
    env: nativeEnvironment(env),
    signal,
  })
  if (version.code !== 0 || !supportedVersion(version.stdout)) {
    throw new LlmUnavailableError("Codex CLI 0.177.4 or newer is required for native judging")
  }
  return executable
}

function supportedVersion(value: string): boolean {
  const match = /\bcodex-cli\s+(\d+)\.(\d+)\.(\d+)\b/i.exec(value)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  return major > 0 || (major === 0 && (minor > 177 || (minor === 177 && patch >= 4)))
}

function nativeEnvironment(input: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...input }
  delete env.RULECAST_HOME
  return env
}

function parseEvent(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line)
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}
