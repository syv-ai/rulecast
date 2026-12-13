import { access, constants, mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import path from "node:path"

import { commandPath } from "../../../core/which"
import { runCli } from "./cli"
import {
  FINDINGS_SCHEMA,
  type LlmFinding,
  type LlmProvider,
  type LlmRequest,
  LlmUnavailableError,
  responseSchema,
} from "./types"

const SYSTEM_PROMPT =
  "You check one source file against a list of rules. Never edit files, run commands or ask questions. " +
  "Return only a JSON object matching this schema: " +
  JSON.stringify(FINDINGS_SCHEMA)

async function executable(env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<{ entry: string; node: string }> {
  signal.throwIfAborted()
  const candidate = env.RULECAST_PI_CLI ?? (await commandPath("pi", signal, env.PATH ?? ""))
  if (!candidate) throw new LlmUnavailableError("Pi is not installed; install @earendil-works/pi-coding-agent >=1.10.0")
  let entry: string
  try {
    entry = await realpath(candidate)
    const root = path.resolve(path.dirname(entry), "../..")
    const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"))
    const version = /^(\d+)\.(\d+)\.(\d+)$/.exec(pkg.version)
    if (
      pkg.name !== "@earendil-works/pi-coding-agent" ||
      pkg.bin?.pi !== "dist/bundle/cli.js" ||
      entry !== path.join(root, "dist/bundle/cli.js") ||
      !version ||
      Number(version[1]) < 1 ||
      (Number(version[1]) === 1 && Number(version[2]) < 10)
    ) {
      throw new Error("unsupported package")
    }
    await access(entry, constants.R_OK)
  } catch {
    throw new LlmUnavailableError(
      "Cannot verify the public Pi CLI (requires @earendil-works/pi-coding-agent >=1.10.0). " +
        "Wrappers may inject extensions; set RULECAST_PI_CLI to the installed package's dist/bundle/cli.js, not a launcher.",
    )
  }
  const node = await commandPath("node", signal, env.PATH ?? "")
  if (!node) throw new LlmUnavailableError("Pi requires Node >=22.19.0 on PATH")
  const runtime = await runCli(node, ["--version"], { cwd: tmpdir(), input: "", env, signal })
  const version = /^v(\d+)\.(\d+)\.(\d+)\s*$/.exec(runtime.stdout)
  if (
    runtime.code !== 0 ||
    !version ||
    Number(version[1]) < 22 ||
    (Number(version[1]) === 22 && Number(version[2]) < 19)
  ) {
    throw new LlmUnavailableError("Pi requires Node >=22.19.0 on PATH")
  }
  return { entry, node }
}

export const piProvider: LlmProvider = {
  name: "pi",
  async ask(request: LlmRequest): Promise<LlmFinding[]> {
    const slash = request.model.indexOf("/")
    const provider = request.model.slice(0, slash)
    const model = request.model.slice(slash + 1)
    if (slash < 1 || !model || /\s/.test(request.model)) {
      throw new LlmUnavailableError("Pi judging requires an explicit provider/model with an exact model ID")
    }
    const env = { ...request.env }
    if (env.PI_CODING_AGENT_DIR) {
      env.PI_CODING_AGENT_DIR = path.resolve(
        request.cwd,
        env.PI_CODING_AGENT_DIR.replace(/^~(?=$|[/\\])/, env.HOME || homedir()),
      )
    }
    const { entry, node } = await executable(env, request.signal)
    const cwd = await mkdtemp(path.join(tmpdir(), "rulecast-pi-"))
    const isolation = [
      "--offline",
      "--no-session",
      "--no-tools",
      "--no-mcp",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--no-approve",
      "--system-prompt",
      SYSTEM_PROMPT,
      "--append-system-prompt",
      "",
    ]
    try {
      const listed = await runCli(node, [entry, ...isolation, "--list-models"], {
        cwd,
        input: "",
        env,
        signal: request.signal,
      })
      if (listed.code !== 0 || !exactModelAvailable(listed.stdout, provider, model)) {
        throw new LlmUnavailableError(
          `Pi exact model ${request.model} is unavailable; inference was not started. ` +
            "Use an available provider/model and check native Pi authentication; " +
            `extension-only providers are unavailable. ${diagnostic(listed.stderr || listed.stdout)}`,
        )
      }
      request.signal.throwIfAborted()
      const result = await runCli(
        node,
        [entry, "--print", "--mode", "json", ...isolation, "--provider", provider, "--model", request.model],
        { cwd, input: request.prompt, env, signal: request.signal },
      )
      if (result.code !== 0)
        throw new Error(
          `Pi exited ${result.code}: ${diagnostic(result.stderr || result.stdout)}. ` +
            "Check native Pi authentication, model selection and supported flags; extension-only providers are unavailable.",
        )
      return findings(result.stdout, result.stderr)
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  },
  async available({ env, signal }) {
    try {
      const { entry } = await executable(env, signal)
      return { ok: true, detail: entry }
    } catch (error) {
      signal.throwIfAborted()
      return { ok: false, detail: error instanceof Error ? error.message : String(error) }
    }
  },
}

function exactModelAvailable(stdout: string, provider: string, model: string): boolean {
  const lines = stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
  if (lines[0]?.join(" ") !== "provider model context max-out thinking images") return false
  let exact = false
  for (const row of lines.slice(1)) {
    if (
      row.length !== 6 ||
      !/^\d+(?:\.\d+)?[KM]?$/.test(row[2]!) ||
      !/^\d+(?:\.\d+)?[KM]?$/.test(row[3]!) ||
      !["yes", "no"].includes(row[4]!) ||
      !["yes", "no"].includes(row[5]!)
    )
      return false
    if (row[0]!.toLowerCase() === provider.toLowerCase() && row[0] !== provider) return false
    if (row[0] === provider && row[1]!.toLowerCase() === model.toLowerCase()) {
      if (exact || row[0] !== provider || row[1] !== model) return false
      exact = true
    }
  }
  return exact
}

function findings(stdout: string, stderr: string): LlmFinding[] {
  let final: Record<string, unknown> | undefined
  let settled = false
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue
    let event: Record<string, unknown>
    try {
      const value: unknown = JSON.parse(line)
      if (!record(value)) throw new Error("not an event")
      event = value
    } catch {
      throw new Error(`Pi returned malformed JSONL: ${diagnostic(stderr || line)}`)
    }
    if (event.type === "agent_start" || event.type === "message_start" || event.type === "message_update") {
      settled = false
      final = undefined
    }
    if (event.type === "message_end" && record(event.message) && event.message.role === "assistant") {
      final = event.message
      settled = false
    }
    if (event.type === "agent_settled") {
      if (event.aborted === true) throw new Error("Pi aborted before settlement")
      settled = true
    }
  }
  if (!settled || !final) throw new Error(`Pi returned no settled assistant response: ${diagnostic(stderr)}`)
  if (final.errorMessage || final.stopReason !== "stop") {
    throw new Error(
      `Pi assistant failed (${String(final.stopReason)}): ${diagnostic(String(final.errorMessage ?? stderr))}. ` +
        "Check native Pi authentication and model selection; extension-only providers are unavailable with extensions disabled.",
    )
  }
  const text = Array.isArray(final.content)
    ? final.content
        .filter(
          (block): block is { type: "text"; text: string } =>
            record(block) && block.type === "text" && typeof block.text === "string",
        )
        .map((block) => block.text)
        .join("")
    : ""
  try {
    return responseSchema.parse(JSON.parse(text)).findings
  } catch {
    throw new Error(`Pi returned no usable findings JSON: ${diagnostic(stderr || text)}`)
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function diagnostic(text: string): string {
  return text.trim().split("\n")[0]?.slice(0, 300) ?? ""
}
