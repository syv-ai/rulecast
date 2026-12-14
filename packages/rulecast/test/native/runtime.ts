import { spawn } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url))

export async function sandbox() {
  const root = await mkdtemp(path.join(tmpdir(), "rulecast-native-"))
  const cwd = path.join(root, "project")
  const env: NodeJS.ProcessEnv = {}
  for (const key of ["PATH", "TERM", "LANG"]) if (process.env[key]) env[key] = process.env[key]
  Object.assign(env, {
    HOME: path.join(root, "home"),
    CODEX_HOME: path.join(root, "home/codex"),
    PI_CODING_AGENT_DIR: path.join(root, "home/pi"),
    RULECAST_HOME: path.join(root, "home/rulecast"),
  })
  for (const dir of [cwd, ...["HOME", "CODEX_HOME", "PI_CODING_AGENT_DIR", "RULECAST_HOME"].map((k) => env[k]!)]) {
    await mkdir(dir, { recursive: true })
  }
  return {
    root,
    cwd,
    env,
    async close() {
      await rm(root, { recursive: true, force: true })
    },
  }
}

export type Sandbox = Awaited<ReturnType<typeof sandbox>>

export function run(command: string, args: string[], box: Sandbox, input = "", timeout = 30_000, settleRpc = false) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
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
      kill()
    }, timeout)
    child.stdout.on("data", (data) => {
      stdout += data
      if (stdout.length > 4_000_000) kill()
      if (settleRpc && stdout.includes('"type":"agent_settled"')) child.stdin.end()
    })
    child.stderr.on("data", (data) => {
      stderr += data
      if (stderr.length > 4_000_000) kill()
    })
    child.on("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      kill()
      if (timedOut) reject(new Error(`Native command timed out: ${command}\n${stdout}\n${stderr}`))
      else resolve({ code, stdout, stderr })
    })
    child.stdin.on("error", () => {})
    if (settleRpc) child.stdin.write(input)
    else child.stdin.end(input)
  })
}

export async function piEntry(box: Sandbox) {
  const candidates = process.env.RULECAST_NATIVE_PI_ENTRY
    ? [process.env.RULECAST_NATIVE_PI_ENTRY]
    : (box.env.PATH || "")
        .split(path.delimiter)
        .filter(Boolean)
        .flatMap((dir) => [
          path.resolve(dir, "pi"),
          path.resolve(dir, "../lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
        ])
  let entry: string | undefined
  for (const candidate of candidates) {
    const resolved = await realpath(candidate).catch(() => undefined)
    if (resolved?.endsWith(`${path.sep}dist${path.sep}bundle${path.sep}cli.js`)) {
      entry = resolved
      break
    }
  }
  if (!entry)
    throw new Error(
      "Pi prerequisite missing: set RULECAST_NATIVE_PI_ENTRY to published 1.10.0 dist/bundle/cli.js; no launcher",
    )
  const root = path.resolve(path.dirname(entry), "../..")
  const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"))
  if (
    pkg.name !== "@earendil-works/pi-coding-agent" ||
    pkg.version !== "1.10.0" ||
    pkg.bin?.pi !== "dist/bundle/cli.js" ||
    entry !== path.join(root, pkg.bin.pi)
  ) {
    throw new Error(`Expected published Pi 1.10.0 public entry, received ${pkg.name} ${pkg.version} ${entry}`)
  }
  const version = await run(process.execPath, [entry, "--version"], box)
  if (version.code !== 0 || !version.stdout.includes("1.10.0")) throw new Error(JSON.stringify(version))
  console.info(`Native prerequisite: Pi ${version.stdout.trim()} (${entry})`)
  box.env.RULECAST_PI_CLI = entry
  return entry
}

export async function install(box: Sandbox, agent: "pi" | "codex", scope = "shared") {
  await readFile(cli).catch(() => {
    throw new Error("Build Rulecast first: pnpm --filter @syv-ai/rulecast build")
  })
  const bin = path.join(box.cwd, "node_modules/.bin")
  await mkdir(bin, { recursive: true })
  await chmod(cli, 0o755)
  await symlink(cli, path.join(bin, "rulecast"))
  const init = await run("git", ["init", "-q"], box)
  if (init.code !== 0) throw new Error(init.stderr)
  const result = await run(process.execPath, [cli, "install", "--agent", agent, "--scope", scope], box)
  if (result.code !== 0) throw new Error(`Installation failed: ${JSON.stringify(result)}`)
  return result
}

export async function interactive(
  box: Sandbox,
  argv: string[],
  actions: Array<{ wait: string; send: string; delay?: number }>,
  until: string,
) {
  const helper = fileURLToPath(new URL("./terminal.py", import.meta.url))
  const output = await run(
    "python3",
    [helper, JSON.stringify({ argv, cwd: box.cwd, actions, until, timeout: 40 })],
    box,
    "",
    45_000,
  )
  if (output.code !== 0) throw new Error(output.stderr)
  const capture = JSON.parse(output.stdout) as { status: string; transcript: string; actions: number }
  if (capture.status !== "observed")
    throw new Error(
      `UNVERIFIED: ordinary native TUI review did not complete (${capture.actions} actions):\n${capture.transcript}`,
    )
  return capture
}

export async function models(box: Sandbox, baseUrl: string) {
  await writeFile(
    path.join(box.env.PI_CODING_AGENT_DIR!, "models.json"),
    JSON.stringify({
      providers: {
        "native-smoke": {
          baseUrl: `${baseUrl}/v1`,
          api: "openai-completions",
          apiKey: "synthetic-loopback-only",
          models: [{ id: "smoke", contextWindow: 128000, maxTokens: 4096 }],
        },
      },
    }),
  )
}
