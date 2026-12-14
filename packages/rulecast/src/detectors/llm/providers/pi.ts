import { access, constants, mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

import { commandPath } from "../../../core/which"
import { runCli } from "./cli"
import { PI_SDK_WORKER } from "./pi-sdk"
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

async function executable(
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<{ entry: string; sdk: string; node: string }> {
  signal.throwIfAborted()
  const candidate = env.RULECAST_PI_CLI ?? (await commandPath("pi", signal, env.PATH ?? ""))
  if (!candidate) throw new LlmUnavailableError("Pi is not installed; install @earendil-works/pi-coding-agent >=1.10.0")
  let entry: string
  let sdk: string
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
    const exported = pkg.exports?.["."]
    const target = typeof exported === "string" ? exported : exported?.import
    const sdkTarget = typeof target === "string" ? target : target?.default
    if (typeof sdkTarget !== "string" || !sdkTarget.startsWith("./")) throw new Error("missing public SDK export")
    const resolved = await realpath(path.resolve(root, sdkTarget))
    if (!resolved.startsWith(`${root}${path.sep}`)) throw new Error("SDK export escapes package")
    await access(resolved, constants.R_OK)
    sdk = pathToFileURL(resolved).href
    await access(entry, constants.R_OK)
  } catch {
    throw new LlmUnavailableError(
      "Cannot verify the public Pi CLI and SDK root export (requires @earendil-works/pi-coding-agent >=1.10.0). " +
        "Wrappers may inject extensions; set RULECAST_PI_CLI to the installed package's dist/bundle/cli.js, not a launcher.",
    )
  }
  const node = await commandPath("node", signal, env.PATH ?? "")
  if (!node) throw new LlmUnavailableError("Pi requires Node >=22.19.0 on PATH")
  const runtime = await runCli(node, ["--version"], { cwd: tmpdir(), input: "", env, signal, killAfterAbortMs: 200 })
  const version = /^v(\d+)\.(\d+)\.(\d+)\s*$/.exec(runtime.stdout)
  if (
    runtime.code !== 0 ||
    !version ||
    Number(version[1]) < 22 ||
    (Number(version[1]) === 22 && Number(version[2]) < 19)
  ) {
    throw new LlmUnavailableError("Pi requires Node >=22.19.0 on PATH")
  }
  return { entry, sdk, node }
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
    const env = environment(request.cwd, request.env)
    const { sdk, node } = await executable(env, request.signal)
    const cwd = await mkdtemp(path.join(tmpdir(), "rulecast-pi-"))
    try {
      const result = await runCli(
        node,
        ["--input-type=module", "--eval", PI_SDK_WORKER, sdk, provider, model, SYSTEM_PROMPT],
        {
          cwd,
          input: request.prompt,
          env,
          signal: request.signal,
          killAfterAbortMs: 200,
        },
      )
      if (result.code !== 0) throw new Error(`Pi SDK worker exited ${result.code}: ${diagnostic(result.stderr)}`)
      let response: { unavailable?: boolean; error?: string; text?: string }
      try {
        response = JSON.parse(result.stdout)
      } catch {
        throw new Error(`Pi SDK worker returned invalid output: ${diagnostic(result.stderr || result.stdout)}`)
      }
      if (response.error) {
        if (response.unavailable) throw new LlmUnavailableError(response.error)
        throw new Error(`Pi SDK: ${diagnostic(response.error)}`)
      }
      try {
        return responseSchema.parse(JSON.parse(response.text ?? "")).findings
      } catch {
        throw new Error("Pi returned no usable findings JSON")
      }
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  },
  async available({ env, cwd, signal }) {
    try {
      const { entry } = await executable(environment(cwd, env), signal)
      return { ok: true, detail: entry }
    } catch (error) {
      signal.throwIfAborted()
      return { ok: false, detail: error instanceof Error ? error.message : String(error) }
    }
  },
}

function environment(cwd: string, input: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...input }
  if (env.HOME) env.HOME = path.resolve(cwd, env.HOME.replace(/^~(?=$|[/\\])/, homedir()))
  if (env.RULECAST_PI_CLI) env.RULECAST_PI_CLI = path.resolve(cwd, env.RULECAST_PI_CLI)
  if (env.PI_CODING_AGENT_DIR) {
    env.PI_CODING_AGENT_DIR = path.resolve(cwd, env.PI_CODING_AGENT_DIR.replace(/^~(?=$|[/\\])/, env.HOME || homedir()))
  }
  return env
}

function diagnostic(text: string): string {
  return text.trim().split("\n")[0]?.slice(0, 300) ?? ""
}
