import { renderAgentText, repeatedLine } from "../../core/delivery/render-agent"
import { disabledText } from "../../core/disabled"
import type { Adapter } from "../../core/types"
import { CODEX_WORKFLOW_FILES } from "../../core/workflow-assets"
import {
  HOOK_COMMAND,
  HOOK_SCRIPT,
  HOOK_SCRIPT_FILE,
  PERSONAL_HOOK_SCRIPT,
  personalCommand,
  personalCommandDir,
} from "./hook-script"
import { parseCodexGuard } from "./parse"
import { mergeHooks, removeHooks } from "./settings"
import { readTranscript, workspaceSessions } from "./transcript"

export const codexAdapter: Adapter = {
  name: "codex",
  label: "Codex",
  maxContextChars: 9000,
  restoredFiles: 0,
  parse: parseCodexGuard,
  format(delivery, event, options) {
    const text = renderAgentText(delivery, { ...options, notices: false, warnings: false })
    const disabled = (delivery.disabled ?? []).map(disabledText)
    const notices = [
      ...(delivery.notices ?? []),
      ...delivery.warnings,
      ...(disabled.length > 0 ? [`Rules that did not run: ${disabled.join("; ")}`] : []),
    ]
    const output: Record<string, unknown> = {}
    if (event.kind === "guard") {
      if (delivery.findings.length > 0) {
        output.hookSpecificOutput = {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: text,
        }
      }
    } else if (event.kind === "verify") {
      if (delivery.stop === "block" || delivery.stop === "report" || delivery.stop === "incomplete") {
        const preamble =
          delivery.stop === "incomplete"
            ? "Before finishing, state in your final report which rulecast checks did not run. Do not claim they passed."
            : delivery.stop === "report"
              ? "Before finishing, include these unresolved rulecast findings in your final report. Do not fix them just to satisfy this reporting request."
              : delivery.unattended === true
                ? "Resolve these rulecast findings before finishing. If a finding cannot be resolved, explain it in your final report; do not ask for user input."
                : "Resolve these rulecast findings before finishing, or ask the user about a finding you dispute."
        output.decision = "block"
        output.reason = [
          preamble,
          ...(disabled.length > 0 ? [`Not checked:\n${disabled.map((item) => `- ${item}`).join("\n")}`] : []),
          text,
        ]
          .filter(Boolean)
          .join("\n\n")
      } else {
        if (delivery.stop === "capReached") notices.push("Rulecast stop limit reached; unresolved findings:", text)
        else if (text !== "") notices.push(text)
        const repeats = repeatedLine(delivery, true)
        if (repeats !== null && !text.includes(repeats)) notices.push(repeats)
      }
    } else if (text !== "") {
      const hookEventName =
        event.kind === "reset" || event.kind === "start"
          ? "SessionStart"
          : event.kind === "agent-start"
            ? "SubagentStart"
            : event.kind === "prompt"
              ? "UserPromptSubmit"
              : event.kind === "shell-before"
                ? "PreToolUse"
                : event.kind === "edit" || event.kind === "shell-after"
                  ? "PostToolUse"
                  : null
      if (hookEventName !== null) output.hookSpecificOutput = { hookEventName, additionalContext: text }
    }
    if (notices.some(Boolean)) output.systemMessage = notices.filter(Boolean).join("\n\n")
    return { stdout: Object.keys(output).length > 0 ? JSON.stringify(output) : "", exitCode: 0 }
  },
  install: {
    markers: [".codex/"],
    projectDiscovery: "ancestors",
    activationNotice:
      "Codex hooks are configured, not verified as enabled. Open /hooks in Codex to review and trust them.",
    scopes: [
      { scope: "shared", file: ".codex/hooks.json" },
      {
        scope: "personal",
        file: ".codex/hooks.json",
        at: "user",
        userDir: { env: "CODEX_HOME", fallback: ".codex" },
        filesPrefix: ".codex/",
        files: [{ file: HOOK_SCRIPT_FILE, content: PERSONAL_HOOK_SCRIPT, protected: true }],
      },
    ],
    commandFor: (scope, dir) => (scope === "personal" ? personalCommand(dir) : HOOK_COMMAND),
    dirOf: personalCommandDir,
    command: HOOK_COMMAND,
    files: [{ file: HOOK_SCRIPT_FILE, content: HOOK_SCRIPT }, ...CODEX_WORKFLOW_FILES],
    ownershipFile: ".codex/rulecast-owned-files.json",
    merge: mergeHooks,
    remove: removeHooks,
    supportsWriteGuard: true,
  },
  listSessions: workspaceSessions,
  readTranscript,
  listMemories: null,
}
