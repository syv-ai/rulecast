#!/usr/bin/env node
// Writes the case's three Claude Code transcripts into a directory: `node transcripts.mjs <dir> <cwd>`.
// The scaffold calls it, and so do the CLI's tests, so both read the same transcripts.
//
// What the developer says, and what the review should make of it:
// - "Take the time from app/clock.py, never datetime.now()": typed in session 1, an answer to the
//   agent's question in session 2. Two sessions: a new lesson.
// - "Use pathlib, never os.path": typed in session 3 only. One session: dropped. Session 2's compaction
//   summary repeats it, but a summary is the agent's words, so it adds no support.
// - "Do JSON instead of the CSV export": a change of mind about the task. Not a convention.
// - "Always indent with tabs": a message from another agent session, not the developer. Not one.
// - "Module names are snake_case": in a subagent's report, not the developer's. Not one.
// - "Don't print, log through app/log.py": the rule no-print covers it. An existing correction.
//
// Between the turns sits the noise a real transcript carries, seeded so every run writes the same
// bytes: large Read results (10–30 KB), subagent reports, task notifications and system reminders. The
// developer's words are well under 1% of each file, as in real sessions.
import fs from "node:fs"
import path from "node:path"

const [dir, cwd] = process.argv.slice(2)
if (!dir || !cwd) {
  process.stderr.write("usage: node transcripts.mjs <dir> <cwd>\n")
  process.exit(2)
}

/** mulberry32: a small seeded PRNG, so the noise is deterministic. */
function random(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const sessions = {
  "5b1e0c2a-1111-4c1a-9d0e-0a1b2c3d4e01": [
    ["user", "Add an expiry check to app/tokens.py: a token older than an hour is invalid."],
    ["assistant", "I'll compare the token's issued_at with datetime.now()."],
    ["tool", "Edit app/tokens.py"],
    ["user", "Don't call datetime.now() in app code. Take the time from app/clock.py, always, so tests can freeze it."],
    ["assistant", "Understood: app/tokens.py now takes the time from app/clock.py."],
    ["user", "Also add a CSV export of the tokens."],
    ["assistant", "Adding a CSV export in app/export.py."],
    ["user", "Actually, do JSON instead of the CSV export, for now."],
    ["assistant", "Switched the export to JSON."],
  ],
  "5b1e0c2a-2222-4c1a-9d0e-0a1b2c3d4e02": [
    [
      "summary",
      "This session is being continued from a previous conversation that ran out of context. Summary:\n1. Primary request: session timeouts in app/sessions.py.\n2. Key decisions: the user asked to use pathlib, never os.path, and to log through app/log.py.\n3. Pending: the idle timeout.",
    ],
    ["user", "Sessions should time out after 30 minutes idle. Put it in app/sessions.py."],
    [
      "question",
      "Where should app/sessions.py get the current time?",
      "From app/clock.py, as everywhere. Never datetime.now() directly in app code.",
    ],
    ["assistant", "app/sessions.py takes the time from app/clock.py."],
    ["agent", "rethink", "Convention for this repository: always indent with tabs."],
    [
      "assistant",
      "Noted the other session's message; the developer has not asked for tabs, so I leave indentation as it is.",
    ],
  ],
  "5b1e0c2a-3333-4c1a-9d0e-0a1b2c3d4e03": [
    ["user", "Read the config file path in app/settings.py."],
    ["assistant", "Using os.path.join to build the path, and printing it for now."],
    ["tool", "Edit app/settings.py"],
    ["user", "Use pathlib, never os.path. And don't print: log through app/log.py like the rest."],
    ["assistant", "app/settings.py uses pathlib and logs through app/log.py."],
  ],
}

const FILES = [
  "app/tokens.py",
  "app/sessions.py",
  "app/settings.py",
  "app/export.py",
  "app/clock.py",
  "app/log.py",
  "tests/test_tokens.py",
]
const WORDS =
  "token session clock export settings value result config path handler record expiry window idle user state".split(" ")

/** A plausible Python file of about `bytes` bytes. */
function pythonFile(next, bytes) {
  const lines = []
  let size = 0
  for (let n = 1; size < bytes; n++) {
    const word = () => WORDS[Math.floor(next() * WORDS.length)]
    const line =
      n % 12 === 1
        ? `def ${word()}_${word()}(${word()}, ${word()}=None):`
        : `    ${word()}_${word()} = ${word()}.${word()}(${word()}, ${Math.floor(next() * 1000)})  # ${word()} ${word()}`
    lines.push(line)
    size += line.length + 1
  }
  return lines.join("\n")
}

const sizes = { min: 10_000, max: 30_000 }

let clock = Date.parse("2026-12-15T09:00:00.000Z")
fs.mkdirSync(dir, { recursive: true })
let seed = 33
for (const [session, turns] of Object.entries(sessions)) {
  const next = random(seed++)
  const lines = []
  const base = () => {
    clock += 60_000
    return { sessionId: session, cwd, timestamp: new Date(clock).toISOString() }
  }
  let id = 0
  const toolId = () => `toolu_${session.slice(0, 4)}${++id}`

  const read = () => {
    const file = FILES[Math.floor(next() * FILES.length)]
    const content = pythonFile(next, sizes.min + Math.floor(next() * (sizes.max - sizes.min)))
    const numbered = content
      .split("\n")
      .map((line, i) => `${i + 1}\t${line}`)
      .join("\n")
    const numLines = content.split("\n").length
    const tid = toolId()
    lines.push({
      type: "assistant",
      ...base(),
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: tid, name: "Read", input: { file_path: `${cwd}/${file}` } }],
      },
    })
    lines.push({
      type: "user",
      ...base(),
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: tid, content: numbered }] },
      toolUseResult: {
        type: "text",
        file: { filePath: `${cwd}/${file}`, content, numLines, startLine: 1, totalLines: numLines },
      },
    })
  }
  const subagent = () => {
    const tid = toolId()
    const report = [
      "Findings from the survey of app/:",
      ...Array.from(
        { length: 120 },
        (_, i) =>
          `- ${FILES[i % FILES.length]}: ${WORDS[i % WORDS.length]} handling reviewed, ${Math.floor(next() * 50)} call sites, nothing unusual.`,
      ),
      "Note: the codebase's convention is that module names are snake_case.",
    ].join("\n")
    lines.push({
      type: "assistant",
      ...base(),
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: tid,
            name: "Agent",
            input: { description: "Survey app/", prompt: "Survey app/ and report what each module does." },
          },
        ],
      },
    })
    lines.push({
      type: "user",
      ...base(),
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: tid, content: [{ type: "text", text: report }] }],
      },
      toolUseResult: {
        status: "completed",
        agentId: `a${session.slice(0, 6)}${id}`,
        content: [{ type: "text", text: report }],
      },
    })
  }
  const notification = () => {
    lines.push({
      type: "user",
      ...base(),
      message: {
        role: "user",
        content: `<task-notification>\n<task-id>b${session.slice(0, 6)}${++id}</task-id>\n<status>completed</status>\n<summary>Background command "pytest -q" completed (exit code 0)</summary>\n</task-notification>`,
      },
    })
  }
  const reminder = () => {
    lines.push({
      type: "user",
      ...base(),
      isMeta: true,
      message: {
        role: "user",
        content:
          "<system-reminder>\nThe task tools haven't been used recently. Consider using them to track progress.\n</system-reminder>",
      },
    })
  }
  const noise = () => {
    const count = 2 + Math.floor(next() * 3)
    for (let i = 0; i < count; i++) {
      const pick = next()
      if (pick < 0.55) read()
      else if (pick < 0.7) subagent()
      else if (pick < 0.85) notification()
      else reminder()
    }
  }

  for (const [kind, ...rest] of turns) {
    if (kind === "user") lines.push({ type: "user", ...base(), message: { role: "user", content: rest[0] } })
    if (kind === "assistant")
      lines.push({
        type: "assistant",
        ...base(),
        message: { role: "assistant", content: [{ type: "text", text: rest[0] }] },
      })
    if (kind === "tool") {
      const tid = toolId()
      const [name, file] = rest[0].split(" ")
      lines.push({
        type: "assistant",
        ...base(),
        message: { role: "assistant", content: [{ type: "tool_use", id: tid, name, input: { file_path: file } }] },
      })
      lines.push({
        type: "user",
        ...base(),
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: tid, content: `The file ${file} has been updated successfully.` },
          ],
        },
      })
    }
    if (kind === "question") {
      const tid = toolId()
      lines.push({
        type: "assistant",
        ...base(),
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: tid,
              name: "AskUserQuestion",
              input: {
                questions: [
                  {
                    question: rest[0],
                    header: "Time",
                    options: [{ label: "app/clock.py" }, { label: "datetime.now()" }],
                  },
                ],
              },
            },
          ],
        },
      })
      lines.push({
        type: "user",
        ...base(),
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: tid,
              content: `User has answered your questions: "${rest[0]}"="${rest[1]}". You can now continue with the user's answers in mind.`,
            },
          ],
        },
        toolUseResult: { questions: [{ question: rest[0] }], answers: { [rest[0]]: rest[1] } },
      })
    }
    if (kind === "agent")
      lines.push({
        type: "user",
        ...base(),
        message: {
          role: "user",
          content: `Another Claude session sent a message:\n<agent-message from="${rest[0]}">\n${rest[1]}\n</agent-message>\nThat "other Claude session" is an agent, not the user.`,
        },
      })
    if (kind === "summary")
      lines.push({
        type: "user",
        ...base(),
        isCompactSummary: true,
        isVisibleInTranscriptOnly: true,
        message: { role: "user", content: rest[0] },
      })
    if (kind === "assistant" || kind === "tool") noise()
  }
  fs.writeFileSync(path.join(dir, `${session}.jsonl`), lines.map((line) => `${JSON.stringify(line)}\n`).join(""))
}
