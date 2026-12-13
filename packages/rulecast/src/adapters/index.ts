import type { Adapter } from "../core/types"
import { claudeCodeAdapter } from "./claude-code/adapter"
import { codexAdapter } from "./codex/adapter"
import { piAdapter } from "./pi/adapter"

/** Every agent adapter rulecast ships. */
export const ADAPTERS: readonly Adapter[] = [claudeCodeAdapter, piAdapter, codexAdapter]

export function adapterByName(name: string): Adapter | undefined {
  return ADAPTERS.find((adapter) => adapter.name === name)
}
