export const PI_EXTENSION = String.raw`import { spawn } from "node:child_process"
import { access, readFile } from "node:fs/promises"
import { constants } from "node:fs"
import { dirname, resolve, join, delimiter } from "node:path"
import { homedir } from "node:os"
import { fileURLToPath } from "node:url"

export default function rulecast(pi) {
  const key = Symbol.for("rulecast.extension.dispose")
  pi[key]?.()
  const pending = new Set()
  const listeners = new Set()
  const cleanups = new Set()
  function cancel() {
    for (const controller of pending) controller.abort()
    for (const cleanup of cleanups) cleanup()
    cleanups.clear()
  }
  pi[key] = () => {
    cancel()
    for (const unsubscribe of listeners) unsubscribe?.()
    listeners.clear()
  }
  function on(name, handler) { listeners.add(pi.on(name, handler)) }
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
  function warn(ctx, message) {
    if (ctx.hasUI) ctx.ui.notify("rulecast: " + message, "warning")
    else process.stderr.write("rulecast: " + message + "\n")
  }
  async function candidates() {
    const paths = [join(root, "node_modules/.bin/rulecast")]
    try {
      const marker = await readFile(join(root, ".git"), "utf8")
      if (marker.startsWith("gitdir: ")) {
        const gitdir = resolve(root, marker.slice(8).trim())
        const common = resolve(gitdir, (await readFile(join(gitdir, "commondir"), "utf8")).trim())
        paths.push(resolve(common, "../node_modules/.bin/rulecast"))
      }
    } catch {}
    for (const dir of (process.env.PATH || "").split(delimiter).filter(Boolean)) paths.push(resolve(dir, "rulecast"))
    paths.push(join(process.env.RULECAST_INSTALL_DIR || process.env.XDG_BIN_HOME || join(homedir(), ".local/bin"), "rulecast"))
    return [...new Set(paths)]
  }
  async function invoke(event, ctx, hostSignal = ctx.signal) {
    const controller = new AbortController()
    const signal = controller.signal
    const abort = () => controller.abort()
    pending.add(controller)
    if (hostSignal?.aborted) controller.abort()
    hostSignal?.addEventListener("abort", abort, { once: true })
    try {
      if (signal.aborted) return {}
      let executable
      for (const candidate of await candidates()) {
        try { await access(candidate, constants.X_OK); executable = candidate; break } catch {}
      }
      if (!executable) throw new Error("not installed; no rules ran. Install rulecast and run rulecast doctor.")
      const payload = JSON.stringify({
        event: event.type, cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId(),
        reason: event.reason, source: event.source, outcome: event.outcome, toolName: event.toolName,
        toolCallId: event.toolCallId, input: event.input, isError: event.isError,
        details: event.details,
        content: event.content?.map((part) => ({ type: part.type })),
      })
      const output = await new Promise((accept, reject) => {
        const child = spawn(executable, ["hook", "pi"], { cwd: ctx.cwd, stdio: ["pipe", "pipe", "pipe"], signal })
        let stdout = ""
        let stderr = ""
        const timer = setTimeout(() => { child.kill(); reject(new Error("hook timed out; checks may be incomplete.")) }, 120000)
        child.on("error", (error) => { clearTimeout(timer); reject(error) })
        child.stdin.on("error", () => {})
        child.stdout.on("data", (data) => {
          stdout += data
          if (stdout.length > 4 * 1024 * 1024) { child.kill(); reject(new Error("hook output exceeded its limit.")) }
        })
        child.stderr.on("data", (data) => { if (stderr.length < 65536) stderr += data })
        child.on("close", (code) => {
          clearTimeout(timer)
          if (stderr.trim()) warn(ctx, stderr.trim())
          if (code !== 0) reject(new Error("hook failed (exit " + code + "); checks may be incomplete."))
          else accept(stdout)
        })
        child.stdin.end(payload)
      })
      if (signal.aborted || !output.trim()) return {}
      const result = JSON.parse(output)
      if (!result || typeof result !== "object" || Array.isArray(result) ||
          Object.keys(result).some((key) => !["context", "continue", "notice", "block", "reason"].includes(key)) ||
          (result.context !== undefined && typeof result.context !== "string") ||
          (result.notice !== undefined && typeof result.notice !== "string") ||
          (result.continue !== undefined && typeof result.continue !== "boolean") ||
          (result.block !== undefined && typeof result.block !== "boolean") ||
          (result.reason !== undefined && typeof result.reason !== "string") ||
          (result.block === true && typeof result.reason !== "string")) throw new Error("malformed hook response; checks may be incomplete.")
      if (result.notice) warn(ctx, result.notice)
      return result
    } catch (error) {
      if (!signal?.aborted) warn(ctx, error instanceof Error ? error.message : String(error))
      return {}
    } finally {
      pending.delete(controller)
      hostSignal?.removeEventListener("abort", abort)
    }
  }
  function attach(result) {
    if (result.context) pi.sendMessage({ customType: "rulecast", content: result.context, display: false })
  }
  on("session_start", async (event, ctx) => {
    cancel()
    attach(await invoke(event, ctx))
  })
  on("session_shutdown", async () => { cancel() })
  on("session_compact", async (event, ctx) => { attach(await invoke(event, ctx)) })
  on("input", async (event, ctx) => {
    if (event.source !== "extension") attach(await invoke(event, ctx))
  })
  on("tool_call", async (event, ctx) => {
    if (!["bash", "write", "edit"].includes(event.toolName)) return
    const result = await invoke(event, ctx)
    if (result.block === true) return { block: true, reason: result.reason }
    attach(result)
  })
  on("tool_result", async (event, ctx) => {
    if (!["bash", "read", "write", "edit"].includes(event.toolName)) return
    const result = await invoke(event, ctx)
    if (result.context) return {
      content: [...event.content, { type: "text", text: result.context }],
      details: event.details,
      structuredContent: event.structuredContent,
      usage: event.usage,
      isError: event.isError,
    }
  })
  on("agent_before_settle", async (event, ctx) => {
    if (event.outcome !== "completed" || ctx.signal?.aborted) return
    const controller = new AbortController()
    const abort = () => controller.abort()
    ctx.signal?.addEventListener("abort", abort, { once: true })
    const unsubscribe = ctx.hasUI ? ctx.ui.onTerminalInput((data) => {
      if (data === "\u001b" || data === "\u001b[27u") {
        controller.abort()
        ctx.abort()
      }
    }) : () => {}
    const cleanup = () => {
      controller.abort()
      unsubscribe()
      ctx.signal?.removeEventListener("abort", abort)
    }
    cleanups.add(cleanup)
    try {
      const result = await invoke(event, ctx, controller.signal)
      if (controller.signal.aborted || ctx.signal?.aborted) return
      const response = {}
      if (result.context) response.entries = [...event.entries, { type: "custom_message", customType: "rulecast", content: result.context, display: false }]
      if (result.continue === true && (result.context || event.context.canContinue)) response.continue = true
      return response
    } finally {
      cleanup()
      cleanups.delete(cleanup)
    }
  })
}
`
