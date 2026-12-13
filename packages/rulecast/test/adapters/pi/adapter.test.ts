import { describe, expect, it } from "vitest"
import { piAdapter } from "../../../src/adapters/pi/adapter"
import { emptyDelivery } from "../../../src/core/types"

const input = (event: string, extra = {}) => ({ event, cwd: "/project", sessionId: "session", ...extra })

describe("Pi adapter", () => {
  it("keeps starts, compactions and real user prompts distinct", async () => {
    expect(await piAdapter.parse(input("session_start"))).toMatchObject({ event: { kind: "start" }, warmup: true })
    expect(await piAdapter.parse(input("session_compact"))).toMatchObject({ event: { kind: "reset" } })
    expect(await piAdapter.parse(input("input", { source: "rpc" }))).toMatchObject({ event: { kind: "prompt" } })
    expect((await piAdapter.parse(input("input", { source: "extension" })))?.event).toBeNull()
    expect((await piAdapter.parse(input("agent_before_settle", { outcome: "aborted" })))?.event).toBeNull()
  })

  it("pairs shell calls even when the command fails after changing files", async () => {
    const call = { toolName: "bash", toolCallId: "call", input: { command: "echo changed > file; false" } }
    expect((await piAdapter.parse(input("tool_call", call)))?.event).toMatchObject({
      kind: "shell-before",
      toolUseId: "call",
    })
    expect((await piAdapter.parse(input("tool_result", { ...call, isError: true })))?.event).toMatchObject({
      kind: "shell-after",
      toolUseId: "call",
      failed: true,
      command: call.input.command,
    })
  })

  it("only acknowledges a complete successful text read", async () => {
    const read = {
      toolName: "read",
      input: { path: "guide.md" },
      isError: false,
      content: [{ type: "text", text: "whole file" }],
    }
    const parse = async (extra = {}) => (await piAdapter.parse(input("tool_result", { ...read, ...extra })))?.event
    expect(await parse()).toMatchObject({ kind: "touch", completeRead: true })
    expect(await parse({ input: { path: "guide.md", limit: 1 } })).toMatchObject({ completeRead: false })
    expect(await parse({ input: { path: "guide.md", offset: 2 } })).toMatchObject({ completeRead: false })
    expect(await parse({ details: { truncation: { truncated: true } } })).toMatchObject({ completeRead: false })
    expect(await parse({ isError: true })).toMatchObject({ completeRead: false, failed: true })
    expect(await parse({ content: [{ type: "image" }] })).toMatchObject({ completeRead: false })
  })

  it("separates operator warnings from model context and lets the core cap continuations", () => {
    const delivery = {
      ...emptyDelivery(),
      warnings: ["detector unavailable"],
      notices: ["config changed"],
      agentNotices: ["model instruction"],
      stop: "block" as const,
    }
    const event = { cwd: "/project", files: [], kind: "verify" as const }
    const result = JSON.parse(piAdapter.format(delivery, event, { maxMatchesPerRule: 5 }).stdout)
    expect(result.context).toContain("model instruction")
    expect(result.context).not.toContain("detector unavailable")
    expect(result.context).not.toContain("config changed")
    expect(result.notice).toContain("detector unavailable")
    expect(result.continue).toBe(true)
    expect(
      JSON.parse(piAdapter.format({ ...delivery, stop: "capReached" }, event, { maxMatchesPerRule: 5 }).stdout)
        .continue,
    ).toBeUndefined()
  })

  it("installs once without changing foreign resources and removes only its reference", () => {
    const install = piAdapter.install!
    const settings = {
      extensions: ["./other.ts", { source: "npm:foreign", extensions: ["x"] }],
      packages: ["npm:foreign"],
      theme: "dark",
    }
    const merged = install.merge(settings, install.command, 1000).settings
    expect(install.merge(merged, install.command, 1000).settings).toEqual(merged)
    expect(install.remove(merged).settings).toEqual(settings)
    expect(settings.extensions).toHaveLength(2)
    expect(install.merge(settings, install.command, 1000, { upgradeOnly: true }).settings).toEqual(settings)
    expect(() => install.merge({ extensions: "not an array" }, install.command, 1000)).toThrow()
  })
})
