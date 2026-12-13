import { describe, expect, test } from "vitest"

import { codexAdapter } from "../../../src/adapters/codex/adapter"

const install = codexAdapter.install!

describe("Codex hook installation transforms", () => {
  test("preserves foreign hooks and metadata through install, repeat install and removal", () => {
    const foreign = { type: "command", command: "notify-user", timeout: 123 }
    const settings = { description: "Team hooks", custom: { enabled: true }, hooks: { Stop: [{ hooks: [foreign] }] } }
    const snapshot = JSON.stringify(settings)
    const first = install.merge(settings, install.command, 90000)
    const second = install.merge(first.settings, install.command, 90000)
    expect(JSON.stringify(settings)).toBe(snapshot)
    expect(second.settings).toEqual(first.settings)
    expect(second.added).toEqual([])
    expect(second.updated).toEqual([])
    expect(install.remove(second.settings).settings).toEqual(settings)
    expect(install.remove(settings)).toEqual({ settings, removed: [] })
  })

  test("subscribes every agent role and allows child verification the same deadline as Stop", () => {
    const result = install.merge({}, install.command, 90500)
    const hooks = (result.settings as { hooks: Record<string, { matcher?: string; hooks: { timeout: number }[] }[]> })
      .hooks
    const start = hooks.SubagentStart![0]!
    const stop = hooks.SubagentStop![0]!
    expect(start.matcher).toBeUndefined()
    expect(stop.matcher).toBeUndefined()
    expect(stop.hooks[0]!.timeout * 1000).toBeGreaterThan(90500)
    expect(stop.hooks[0]!.timeout).toBe(hooks.Stop![0]!.hooks[0]!.timeout)
    expect(install.remove(result.settings).settings).toEqual({})
  })

  test("upgrades owned hooks without deleting foreign handlers in the same group", () => {
    const foreign = { type: "command", command: "notify-user" }
    const old = {
      hooks: {
        Stop: [{ matcher: "*", custom: "kept", hooks: [foreign, { type: "command", command: "rulecast hook codex" }] }],
      },
    }
    const upgraded = install.merge(old, install.command, 90000)
    const result = upgraded.settings as { hooks: { Stop: { hooks: unknown[] }[] } }
    expect(result.hooks.Stop[0]).toEqual({ matcher: "*", custom: "kept", hooks: [foreign] })
    expect(upgraded.updated).toContain("Stop")
    expect(install.remove(upgraded.settings).settings).toEqual({
      hooks: { Stop: [{ matcher: "*", custom: "kept", hooks: [foreign] }] },
    })
    expect(install.merge(upgraded.settings, install.command, 90000).updated).toEqual([])
  })

  test("upgrade-only does not introduce new lifecycle subscriptions", () => {
    const result = install.merge({}, install.command, 60000, { upgradeOnly: true })
    expect(result.added).toEqual([])
    expect(install.remove(result.settings).removed).toEqual([])
  })

  test("only guard installation subscribes apply_patch before execution and disabling guard removes it", () => {
    const ordinary = install.merge({}, install.command, 60000)
    const guarded = install.merge(ordinary.settings, install.command, 60000, { guard: true })
    const matcher = (settings: unknown) =>
      (settings as { hooks: { PreToolUse: { matcher: string }[] } }).hooks.PreToolUse[0]!.matcher
    expect(new RegExp(matcher(ordinary.settings)).test("apply_patch")).toBe(false)
    expect(new RegExp(matcher(guarded.settings)).test("apply_patch")).toBe(true)
    expect(new RegExp(matcher(guarded.settings)).test("Bash")).toBe(true)
    expect(install.merge(guarded.settings, install.command, 60000).settings).toEqual(ordinary.settings)
  })

  test("invalid settings are rejected rather than overwritten", () => {
    for (const settings of [[], null, { hooks: [] }, { hooks: { Stop: {} } }]) {
      expect(() => install.merge(settings, install.command, 60000)).toThrow()
      expect(() => install.remove(settings)).toThrow()
    }
  })
})
