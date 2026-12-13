import { PI_WORKFLOW_FILES } from "../../core/pi-workflow-assets"
import type { AdapterInstall } from "../../core/types"
import { PI_EXTENSION } from "./extension"

const reference = "./rulecast.ts"

function settingsObject(settings: unknown): Record<string, unknown> {
  if (settings === null || typeof settings !== "object" || Array.isArray(settings)) {
    throw new Error("Pi settings must be a JSON object")
  }
  const object = settings as Record<string, unknown>
  if (object.extensions !== undefined && !Array.isArray(object.extensions)) {
    throw new Error('Pi settings "extensions" must be an array')
  }
  return object
}

const owned = (value: unknown) => value === reference || value === "rulecast.ts"

export const piInstall: AdapterInstall = {
  markers: [".pi/"],
  projectDiscovery: "launch",
  activationNotice: "Approve the Pi extension when Pi asks, then reload or restart Pi.",
  scopes: [
    { scope: "shared", file: ".pi/settings.json", referenceMode: "value" },
    {
      scope: "personal",
      file: ".pi/settings.json",
      referenceMode: "value",
      at: "user",
      userDir: { env: "PI_CODING_AGENT_DIR", fallback: ".pi/agent" },
      filesPrefix: ".pi/",
    },
  ],
  command: reference,
  files: [{ file: ".pi/rulecast.ts", content: PI_EXTENSION }, ...PI_WORKFLOW_FILES],
  ownershipFile: ".pi/rulecast-owned-files.json",
  supportsWriteGuard: true,
  merge(settings, command, _verifyMs, options) {
    const object = settingsObject(settings)
    const extensions = (object.extensions ?? []) as unknown[]
    const exists = extensions.some(owned)
    if (!exists && options?.upgradeOnly) return { settings: object, added: [] }
    let kept = false
    const next = extensions.flatMap((entry) => {
      if (!owned(entry)) return [entry]
      if (kept) return []
      kept = true
      return [command]
    })
    if (!exists) next.push(command)
    return {
      settings: { ...object, extensions: next },
      added: exists ? [] : ["rulecast extension"],
      updated: exists && extensions.some((entry) => owned(entry) && entry !== command) ? ["rulecast extension"] : [],
    }
  },
  remove(settings) {
    const object = settingsObject(settings)
    const extensions = (object.extensions ?? []) as unknown[]
    if (!extensions.some(owned)) return { settings: object, removed: [] }
    return {
      settings: { ...object, extensions: extensions.filter((entry) => !owned(entry)) },
      removed: ["rulecast extension"],
    }
  },
}
