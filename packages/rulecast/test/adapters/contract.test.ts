import { describe, expect, test } from "vitest"

import { ADAPTERS } from "../../src/adapters"
import { claudeCodeAdapter } from "../../src/adapters/claude-code/adapter"
import type { Event } from "../../src/core/types"
import { type AdapterFixture, adapterContract } from "../../src/testing/adapter-contract"
import { claudeCodePayload } from "../helpers/payloads"

const editEvent: Event = { kind: "edit", files: ["src/math.ts"], cwd: "/project", session: { id: "s1" } }

const claudeCode: AdapterFixture = {
  payloads: [
    "post-tool-use.read.complete",
    "post-tool-use.edit",
    "stop",
    "user-prompt-submit",
    "session-start.compact",
    "session-start.startup",
    "pre-tool-use.bash",
    "post-tool-use-failure.bash",
  ].map((name) => {
    const input = claudeCodePayload(name)
    // Recorded from the adapter itself: this case pins that parsing stays stable and pure. What
    // each payload *should* parse to is asserted by hand in adapters/claude-code/parse.test.ts,
    // which stays the authority. A second adapter's fixture would be written out by hand.
    return { name, input, expected: claudeCodeAdapter.parse(input) }
  }),
  deliveries: [
    {
      name: "one new error finding",
      event: editEvent,
      delivery: {
        findings: [
          {
            rule: "no-silent-except",
            severity: "error",
            id: "id",
            status: "new",
            file: "src/math.ts",
            line: 4,
            endLine: 4,
            column: 5,
            message: "src/math.ts:4 swallows an exception.",
            count: 1,
          },
        ],
        preexistingSummary: [],
        references: [{ ref: "conventions/errors.md#swallowed", state: "full", content: "Handle it." }],
        touches: [],
        stop: null,
        warnings: ["one rule was skipped"],
        templates: {},
        omitted: { findings: [], rules: 0, preexisting: 0 },
        overflowPaths: [],
      },
    },
  ],
  // An event key holding only rulecast's own groups is dropped on remove, so the second fixture
  // keeps a foreign hook — which is the case worth pinning: uninstalling rulecast must not remove
  // the user's own hooks.
  settings: [{}, { hooks: { PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo mine" }] }] } }],
}

const pi: AdapterFixture = {
  payloads: [
    {
      name: "successful native write",
      input: {
        event: "tool_result",
        toolName: "write",
        input: { path: "src/math.ts" },
        cwd: "/project",
        sessionId: "s1",
        isError: false,
      },
      expected: { cwd: "/project", event: { ...editEvent, files: ["/project/src/math.ts"] }, warmup: false },
    },
    {
      name: "settling a completed turn",
      input: { event: "agent_before_settle", outcome: "completed", cwd: "/project", sessionId: "s1" },
      expected: {
        cwd: "/project",
        event: { kind: "verify", files: [], cwd: "/project", session: { id: "s1" } },
        warmup: false,
      },
    },
  ],
  deliveries: claudeCode.deliveries,
  settings: [{ extensions: [] }, { extensions: ["./foreign.ts", { source: "npm:foreign" }], theme: "dark" }],
}

const codex: AdapterFixture = {
  payloads: [
    {
      name: "native patch result",
      input: {
        hook_event_name: "PostToolUse",
        tool_name: "apply_patch",
        tool_use_id: "t1",
        tool_input: { command: "*** Begin Patch\n*** Update File: src/math.ts\n@@\n-old\n+new\n*** End Patch" },
        tool_response: "Success",
        cwd: "/project",
        session_id: "s1",
      },
      expected: { cwd: "/project", event: { ...editEvent, toolUseId: "t1" }, warmup: false },
    },
    {
      name: "native stop",
      input: { hook_event_name: "Stop", stop_hook_active: false, cwd: "/project", session_id: "s1" },
      expected: {
        cwd: "/project",
        event: { kind: "verify", files: [], cwd: "/project", session: { id: "s1" } },
        warmup: false,
      },
    },
  ],
  deliveries: claudeCode.deliveries,
  settings: claudeCode.settings,
}

const FIXTURES: Record<string, AdapterFixture> = { "claude-code": claudeCode, pi, codex }

test("every adapter has a contract fixture", () => {
  expect(ADAPTERS.map((adapter) => adapter.name).sort()).toEqual(Object.keys(FIXTURES).sort())
})

for (const adapter of ADAPTERS) {
  describe(`${adapter.name} adapter contract`, () => {
    for (const contractCase of adapterContract(adapter, FIXTURES[adapter.name]!)) {
      test(contractCase.name, () => contractCase.run())
    }
  })
}
