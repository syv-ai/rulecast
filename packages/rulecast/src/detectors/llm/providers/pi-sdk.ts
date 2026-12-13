export const PI_SDK_WORKER = `
const [root, provider, id, systemPrompt] = process.argv.slice(1);
let session;
const respond = response => new Promise((resolve, reject) => {
  process.stdout.write(JSON.stringify(response), error => error ? reject(error) : resolve());
});
try {
  const sdk = await import(root);
  const modelRuntime = await sdk.ModelRuntime.create({ allowModelNetwork: false });
  const available = await modelRuntime.getAvailable();
  const model = available.find(model => model.provider === provider && model.id === id);
  if (!model) {
    await respond({ unavailable: true, error: 'Pi exact model ' + provider + '/' + id + ' is unavailable; inference was not started. Check native Pi authentication; extension-only providers are unavailable.' });
    process.exit(0);
  }
  const resourceLoader = {
    getExtensions: () => ({ extensions: [], errors: [], runtime: sdk.createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
  const settingsManager = sdk.SettingsManager.inMemory({
    compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: 'off',
  });
  const result = await sdk.createAgentSession({
    cwd: process.cwd(), modelRuntime, model, thinkingLevel: 'off',
    tools: [], customTools: [], resourceLoader, settingsManager,
    sessionManager: sdk.SessionManager.inMemory(process.cwd()),
  });
  session = result.session;
  if (result.modelFallbackMessage || session.model !== model || session.getActiveToolNames().length !== 0) {
    throw new Error('Pi SDK did not preserve the exact model and empty tool set; inference was not started');
  }
  let final;
  let settled = false;
  let failure;
  session.subscribe(event => {
    if (['agent_start', 'message_start', 'message_update'].includes(event.type)) {
      settled = false;
      final = undefined;
    }
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      final = event.message;
      settled = false;
      if (event.message.content.some(block => block.type === 'toolCall')) {
        failure = 'Pi returned an unexpected tool call';
        void session.abort();
      }
    }
    if (event.type === 'tool_execution_start') {
      failure = 'Pi attempted an unexpected tool call';
      void session.abort();
    }
    if (event.type === 'agent_settled') {
      settled = true;
      if (event.aborted) failure = 'Pi aborted before settlement';
    }
  });
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  await session.prompt(prompt, { expandPromptTemplates: false });
  await session.waitForIdle();
  if (failure) throw new Error(failure);
  if (!settled || !final) throw new Error('Pi returned no settled assistant response');
  if (final.errorMessage || final.stopReason !== 'stop') {
    throw new Error('Pi assistant failed (' + final.stopReason + '): ' + (final.errorMessage || 'incomplete response'));
  }
  const text = final.content.filter(block => block.type === 'text').map(block => block.text).join('');
  await respond({ text });
} catch (error) {
  await respond({ error: error instanceof Error ? error.message : String(error) });
} finally {
  session?.dispose();
}
process.exit(0);
`
