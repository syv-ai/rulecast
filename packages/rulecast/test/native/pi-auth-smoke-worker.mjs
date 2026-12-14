import { writeFileSync } from "node:fs"

const [root, authPath, requestedModel, mode, marker, summaryPath] = process.argv.slice(2)
process.env.PI_OFFLINE = "1"
process.env.PI_SKIP_VERSION_CHECK = "1"
const sdk = await import(root)
let runtime
let modelRuntime
let final
let settled = false
let aborted = false
let forbidden = false
let requests = 0
let reporting
let stage = "setup"
const summary = () => ({
  mode,
  model: requestedModel,
  requests,
  settled,
  aborted,
  forbidden,
  idle: runtime?.session.isIdle === true,
  finalMarker: final?.content.some((block) => block.type === "text" && block.text.trim() === marker) === true,
  stopReason: final?.stopReason,
  assistantError: !!final?.errorMessage,
  responseModel: final ? `${final.provider}/${final.model}` : undefined,
  usage: final?.usage,
})
try {
  modelRuntime = await sdk.ModelRuntime.create({ authPath, modelsPath: null, allowModelNetwork: false })
  const model = (await modelRuntime.getAvailable()).find((model) => `${model.provider}/${model.id}` === requestedModel)
  if (!model || requestedModel !== "openai-codex/gpt-5.6-luna") throw new Error("Unavailable exact model")
  const settingsManager = sdk.SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false },
    cacheWarming: "off",
    quietStartup: true,
    enableSkillCommands: false,
  })
  const extensionRuntime = sdk.createExtensionRuntime()
  const resourceLoader = {
    getExtensions: () => ({ extensions: [], errors: [], runtime: extensionRuntime }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => "Answer the synthetic smoke prompt exactly. Do not use tools.",
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  }
  runtime = await sdk.createAgentSessionRuntime(
    async ({ cwd, agentDir, sessionManager }) => {
      const services = { cwd, agentDir, modelRuntime, settingsManager, resourceLoader, diagnostics: [] }
      const result = await sdk.createAgentSessionFromServices({
        services,
        sessionManager,
        model,
        thinkingLevel: "off",
        tools: [],
        customTools: [],
      })
      if (result.modelFallbackMessage || result.session.model !== model || result.session.getActiveToolNames().length) {
        throw new Error("Unsafe session configuration")
      }
      return { ...result, services, diagnostics: [] }
    },
    {
      cwd: process.cwd(),
      agentDir: process.env.PI_CODING_AGENT_DIR,
      sessionManager: sdk.SessionManager.inMemory(process.cwd()),
    },
  )
  runtime.session.subscribe((event) => {
    if (event.type === "agent_start") {
      requests++
      if (requests > 1) {
        forbidden = true
        void runtime.session.abort()
      }
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
      final = event.message
      if (final.content.some((block) => block.type === "toolCall")) {
        forbidden = true
        void runtime.session.abort()
      }
    }
    if (event.type === "tool_execution_start") {
      forbidden = true
      void runtime.session.abort()
    }
    if (event.type === "agent_settled") {
      settled = true
      aborted = event.aborted === true
      reporting = (async () => {
        await runtime.session.waitForIdle()
        writeFileSync(summaryPath, JSON.stringify(summary()))
        process.stderr.write("PAID_SMOKE_SETTLED\n")
      })()
    }
  })
  const prompt = `Reply with exactly ${marker} and nothing else. Do not use tools.`
  stage = "mode"
  process.on("exit", (code) => {
    if (mode === "interactive" && code === 0) process.stdout.write("PAID_SMOKE_EXIT\n")
  })
  if (mode === "print") {
    const code = await sdk.runPrintMode(runtime, { mode: "text", initialMessage: prompt })
    await reporting
    process.exitCode = code
  } else if (mode === "rpc") {
    await sdk.runRpcMode(runtime)
  } else if (mode === "interactive") {
    await new sdk.InteractiveMode(runtime, { initialMessage: prompt }).run()
  } else {
    throw new Error("Unknown mode")
  }
} catch {
  writeFileSync(summaryPath, JSON.stringify({ ...summary(), failure: stage }))
  await runtime?.dispose()
  await modelRuntime?.settleCredentialWrites()
  process.exitCode = 1
}
