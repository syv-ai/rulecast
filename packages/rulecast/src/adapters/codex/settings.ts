import { HOOK_COMMAND, personalCommandDir } from "./hook-script"

type JsonObject = Record<string, unknown>

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isOurs = (hook: unknown): boolean =>
  isObject(hook) &&
  hook.type === "command" &&
  typeof hook.command === "string" &&
  (hook.command === HOOK_COMMAND ||
    personalCommandDir(hook.command) !== null ||
    /^(?:\S*\/)?rulecast hook codex$/.test(hook.command))

function hooksOf(settings: unknown): JsonObject {
  if (!isObject(settings)) throw new Error("Codex hooks settings must be a JSON object")
  const hooks = settings.hooks ?? {}
  if (!isObject(hooks)) throw new Error('Codex "hooks" must be an object')
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) throw new Error(`Codex "hooks.${event}" must be an array`)
  }
  return hooks
}

function strip(groups: unknown[]): unknown[] {
  return groups.flatMap((group): unknown[] => {
    if (!isObject(group) || !Array.isArray(group.hooks) || !group.hooks.some(isOurs)) return [group]
    const hooks = group.hooks.filter((hook) => !isOurs(hook))
    return hooks.length > 0 ? [{ ...group, hooks }] : []
  })
}

function owns(groups: unknown[]): boolean {
  return groups.some((group) => isObject(group) && Array.isArray(group.hooks) && group.hooks.some(isOurs))
}

export function mergeHooks(
  settings: unknown,
  command: string,
  verifyMs: number,
  options: { upgradeOnly?: boolean; guard?: boolean } = {},
): { settings: JsonObject; added: string[]; updated: string[] } {
  const original = hooksOf(settings)
  const hooks: JsonObject = { ...original }
  const added: string[] = []
  const updated: string[] = []
  const wanted = [
    { event: "SessionStart", matcher: "^(startup|resume|clear|compact|fork)$", timeout: 5 },
    { event: "UserPromptSubmit", timeout: 5 },
    { event: "PreToolUse", matcher: options.guard ? "^(Bash|apply_patch)$" : "^Bash$", timeout: 5 },
    { event: "PostToolUse", matcher: "^(Bash|apply_patch)$", timeout: 5 },
    { event: "SubagentStart", timeout: 5 },
    { event: "Stop", timeout: Math.ceil(verifyMs / 1000) + 10 },
    { event: "SubagentStop", timeout: Math.ceil(verifyMs / 1000) + 10 },
  ]
  for (const { event, matcher, timeout } of wanted) {
    const groups = (original[event] ?? []) as unknown[]
    const existing = owns(groups)
    if (options.upgradeOnly && !existing) continue
    const group = {
      ...(matcher === undefined ? {} : { matcher }),
      hooks: [
        {
          type: "command",
          command,
          timeout,
          ...(event === "Stop" || event === "SubagentStop" ? {} : { additionalContextLimit: 10000 }),
        },
      ],
    }
    const next = [...strip(groups), group]
    if (JSON.stringify(groups) === JSON.stringify(next)) continue
    hooks[event] = next
    ;(existing ? updated : added).push(event)
  }
  for (const [event, groups] of Object.entries(original)) {
    if (wanted.some((item) => item.event === event) || !owns(groups as unknown[])) continue
    const next = strip(groups as unknown[])
    if (next.length > 0) hooks[event] = next
    else delete hooks[event]
    updated.push(event)
  }
  return { settings: { ...(settings as JsonObject), hooks }, added, updated }
}

export function removeHooks(settings: unknown): { settings: JsonObject; removed: string[] } {
  const original = hooksOf(settings)
  const hooks: JsonObject = { ...original }
  const removed: string[] = []
  for (const [event, groups] of Object.entries(original)) {
    if (!owns(groups as unknown[])) continue
    removed.push(event)
    const remaining = strip(groups as unknown[])
    if (remaining.length > 0) hooks[event] = remaining
    else delete hooks[event]
  }
  const result = { ...(settings as JsonObject) }
  if (removed.length > 0) {
    if (Object.keys(hooks).length > 0) result.hooks = hooks
    else delete result.hooks
  }
  return { settings: result, removed }
}
