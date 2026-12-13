import { existsSync } from "node:fs"
import { chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { beforeEach, describe, expect, test, vi } from "vitest"

import { stringify } from "yaml"

import { HOOK_COMMAND } from "../../src/adapters/claude-code/hook-script"
import { INSTALL_COMMAND, pinnedInstallCommand } from "../../src/core/binary-home"
import { FINDINGS_LOG, FINDINGS_LOG_ROTATED, FINDINGS_WEEKLY } from "../../src/core/stats/log"
import { runCli } from "../helpers/cli"
import { localConfig } from "../helpers/config"
import { createRepo, git } from "../helpers/git"
import { stateDirFor, TEST_HOME, testEnv } from "../helpers/home"
import { linkTool } from "../helpers/linters"
import { stubAgentCli } from "../helpers/llm"
import {
  breakPathRulecast,
  type InstalledOnPath,
  LOOKUP_FIXTURES,
  lookupEnv,
  lookupSetup,
  type Place,
} from "../helpers/lookup"
import { createProject } from "../helpers/project"
import { createRuleRepo } from "../helpers/rule-repo"

/** doctor reads a real environment; nothing the machine happens to have installed may decide a test. */
beforeEach(() => {
  vi.stubEnv("PATH", "/usr/bin:/bin")
  // The hooks' last resort is install.sh's rulecast under $HOME/.local/bin (core/binary-home.ts).
  vi.stubEnv("HOME", "/nonexistent-home")
  return () => vi.unstubAllEnvs()
})

const doctor = (cwd: string) => runCli(cwd, ["doctor"])

const MANIFEST = stringify([
  {
    id: "demo/no-print",
    name: "No print calls",
    files: "\\.py$",
    detect: { regex: { pattern: "print\\(" } },
    message: "{{file}}:{{line}} prints.",
  },
])

const RULE = (id: string) => ({
  id,
  name: id,
  files: "\\.ts$",
  detect: { regex: { pattern: "forbidden" } },
  message: "{{file}}:{{line}} is forbidden.",
})

describe("rulecast doctor", () => {
  test("reports the mode and where it came from", async () => {
    const mode = async (settings: Record<string, unknown>, env: Record<string, string> = {}) => {
      const root = await createRepo({ ".rulecast-config.yaml": localConfig([RULE("a")], settings) })
      const result = await runCli(root, ["doctor"], "", { ...testEnv, ...env })
      return result.stdout.split("\n").find((text) => text.startsWith("mode "))
    }
    expect(await mode({})).toBe(
      "mode       attended — default (no RULECAST_MODE, mode or CI); up to 1 blocked stop per prompt",
    )
    expect(await mode({}, { RULECAST_MODE: "unattended" })).toBe(
      "mode       unattended — from RULECAST_MODE=unattended; up to 10 blocked stops per prompt",
    )
    expect(await mode({ mode: "unattended", unattended: { max_blocks: 4 } })).toBe(
      "mode       unattended — from mode: unattended in .rulecast-config.yaml; up to 4 blocked stops per prompt",
    )
    expect(await mode({ mode: "attended" }, { RULECAST_MODE: "unattended" })).toContain("from RULECAST_MODE=unattended")
    expect(await mode({}, { CI: "true" })).toBe(
      "mode       unattended — detected from CI=true; up to 10 blocked stops per prompt",
    )
  })

  test("an unknown RULECAST_MODE is a warning", async () => {
    const root = await createRepo({ ".rulecast-config.yaml": localConfig([RULE("a")]) })
    const result = await runCli(root, ["doctor"], "", { ...testEnv, RULECAST_MODE: "headless" })
    expect(result.stdout).toContain("mode       attended — default (RULECAST_MODE ignored; no mode or CI)")
    expect(result.stdout).toContain(
      "  warning  RULECAST_MODE=headless is ignored — use attended, interactive or unattended",
    )
  })

  test("reports the project, a clean config and the cache paths, and exits 0", async () => {
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([RULE("a"), RULE("b")]),
      "src/x.ts": "const x = 1\n",
      "node_modules/.bin/rulecast": "#!/bin/sh\nexit 0\n",
    })
    await chmod(path.join(root, "node_modules/.bin/rulecast"), 0o755)
    expect(await runCli(root, ["install"])).toMatchObject({ code: 0 })
    const result = await doctor(root)
    expect(result.stdout).toContain(`project    ${root}`)
    expect(result.stdout).toContain(".rulecast-config.yaml — 2 rules, 0 errors, 0 warnings")
    expect(result.stdout).toContain(`home       ${TEST_HOME}`)
    expect(result.stdout).toContain(`project    ${stateDirFor(root)}`)
    expect(result.stdout).toContain("no problems found")
    expect(result.code).toBe(0)
  })

  test("creates the project's state directory, so the printed path is real", async () => {
    const root = await createRepo({ ".rulecast-config.yaml": localConfig([RULE("a")]) })
    await doctor(root)
    expect(existsSync(path.join(stateDirFor(root), "root"))).toBe(true)
  })

  test("an error diagnostic is printed, counted and exits 2", async () => {
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([{ ...RULE("a"), files: "[" }]),
    })
    const result = await doctor(root)
    expect(result.stdout).toContain("error    .rulecast-config.yaml (a):")
    expect(result.stdout).toContain("invalid regex")
    expect(result.stdout).toContain("0 rules, 1 error, 0 warnings")
    // No rules compiled, so the dry run says so rather than printing a bare heading.
    expect(result.stdout).toContain("dry run\n  nothing to run\n")
    // The summary counts the config's error together with the hooks warning.
    expect(result.stdout).toContain("1 error, 1 warning")
    expect(result.code).toBe(2)
  })

  test("a warning is printed and counted but does not fail", async () => {
    // compile's one warning: a branch-like rev. The repo is a real local bare repository, so the
    // fetch succeeds and the warning is the only diagnostic.
    const repo = await createRuleRepo([{ tag: "main", files: { ".rulecast-rules.yaml": MANIFEST } }])
    const root = await createRepo({
      ".rulecast-config.yaml": stringify({
        repos: [{ repo, rev: "main", rules: [{ id: "demo/no-print" }] }],
      }),
      "src/x.ts": "const x = 1\n",
      "app.py": "value = 1\n",
    })
    const result = await doctor(root)
    expect(result.stdout).toContain("looks like a branch")
    expect(result.stdout).toContain("ok       demo/no-print — tried app.py (1 of 1 matching file): no match")
    expect(result.stdout).toContain("1 rule, 0 errors, 1 warning")
    // The summary, not the config line: the config's warning plus the uninstalled hooks. Asserted
    // on the final line so it cannot be satisfied by the substring inside "0 errors, 1 warning".
    expect(result.stdout.trimEnd().split("\n").at(-1)).toBe("0 errors, 2 warnings")
    expect(result.code).toBe(0)
  })

  test("the environment section reports each detector's own checks", async () => {
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([
        {
          id: "lint",
          name: "Lint",
          files: "\\.ts$",
          detect: { linter: { tool: "oxlint" } },
          message: "{{file}}:{{line}} {{ruleId}}: {{message}}",
        },
        {
          id: "shell",
          name: "Shell",
          files: "\\.ts$",
          detect: { command: { run: ["./check.sh", "{{files}}"] } },
          message: "{{file}}:{{line}} bad.",
        },
      ]),
      "src/x.ts": "const x = 1\n",
      "check.sh": "#!/bin/sh\necho '[]'\n",
    })
    await linkTool(root, "oxlint")
    await chmod(path.join(root, "check.sh"), 0o755)
    const result = await doctor(root)
    expect(result.stdout).toContain("environment\n")
    expect(result.stdout).toContain("ok       oxlint — node_modules/.bin/oxlint")
    expect(result.stdout).toContain(`ok       ./check.sh — ${path.join(root, "check.sh")}`)
  })

  describe("a linter installed only in a package", () => {
    const RUFF = {
      id: "lint",
      name: "Lint",
      files: "\\.py$",
      detect: { linter: { tool: "ruff" } },
      message: "{{file}}:{{line}} {{ruleId}}: {{message}}",
    }
    async function stubRuff(dir: string) {
      const bin = path.join(dir, "node_modules", ".bin")
      await mkdir(bin, { recursive: true })
      await writeFile(path.join(bin, "ruff"), "#!/bin/sh\necho '[]'\n")
      await chmod(path.join(bin, "ruff"), 0o755)
    }

    test("is found from the package its files are linted from", async () => {
      const root = await createRepo({
        ".rulecast-config.yaml": localConfig([RUFF]),
        "backend/pyproject.toml": "[project]\nname = 'x'\n",
        "backend/app.py": "x = 1\n",
      })
      await stubRuff(path.join(root, "backend"))
      const result = await doctor(root)
      expect(result.stdout).toContain("ok       ruff — backend/node_modules/.bin/ruff")
    })

    test("missing where some of its files are linted from is an error naming those directories", async () => {
      const root = await createRepo({
        ".rulecast-config.yaml": localConfig([RUFF]),
        "backend/pyproject.toml": "[project]\nname = 'x'\n",
        "backend/app.py": "x = 1\n",
        "frontend/ruff.toml": "",
        "frontend/tool.py": "x = 1\n",
      })
      await stubRuff(path.join(root, "backend"))
      const result = await doctor(root)
      expect(result.stdout).toContain("error    ruff — not installed for frontend")
      expect(result.stdout).toContain("(lint)")
    })
  })

  test("a command that is not executable is an error naming its rule, and exits 2", async () => {
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([
        {
          id: "shell",
          name: "Shell",
          files: "\\.ts$",
          detect: { command: { run: ["./check.sh"] } },
          message: "{{file}}:{{line}} bad.",
        },
      ]),
      "src/x.ts": "const x = 1\n",
      "check.sh": "#!/bin/sh\necho '[]'\n",
    })
    await chmod(path.join(root, "check.sh"), 0o644)
    const result = await doctor(root)
    expect(result.stdout).toContain("error    ./check.sh — not executable (shell)")
    expect(result.code).toBe(2)
  })

  test("more than three rules sharing a failure are truncated", async () => {
    const rules = ["a", "b", "c", "d", "e"].map((id) => ({
      id,
      name: id,
      files: "\\.ts$",
      detect: { command: { run: ["definitely-not-a-real-binary-9x7"] } },
      message: "{{file}}:{{line}} bad.",
    }))
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig(rules),
      "src/x.ts": "const x = 1\n",
    })
    const result = await doctor(root)
    expect(result.stdout).toContain("not installed (a, b, c and 2 more)")
  })

  test("a project with no hooks installed warns and still exits 0", async () => {
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([RULE("a")]),
      "src/x.ts": "const x = 1\n",
    })
    const result = await doctor(root)
    expect(result.stdout).toContain("warning  Claude Code — not installed (run rulecast install here)")
    expect(result.code).toBe(0)
  })

  test.each([
    { marker: "AGENTS.md", label: "Claude Code" },
    { marker: ".claude/CLAUDE.md", label: "Claude Code" },
    { marker: ".pi/settings.json", label: "Pi" },
    { marker: ".codex/config.toml", label: "Codex" },
  ])("diagnoses only the relevant uninstalled agent for $marker", async ({ marker, label }) => {
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([]),
      [marker]: marker.endsWith(".json") ? "{}" : "",
    })
    const result = await doctor(root)
    expect(result.code).toBe(0)
    expect(result.stdout).toContain(`warning  ${label} — not installed`)
    for (const other of ["Claude Code", "Pi", "Codex"].filter((agent) => agent !== label)) {
      expect(result.stdout).not.toContain(`${other} —`)
    }
    expect(result.stdout.trimEnd().split("\n").at(-1)).toBe("0 errors, 1 warning")
  })

  test("finds Codex ancestor hooks and malformed settings in a linked worktree's main checkout", async () => {
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([]),
      "packages/app/.rulecast-config.yaml": localConfig([]),
      "node_modules/.bin/rulecast": "#!/bin/sh\necho 0.8.2\n",
    })
    await chmod(path.join(root, "node_modules/.bin/rulecast"), 0o755)
    expect(await runCli(root, ["install", "--agent", "codex"])).toMatchObject({ code: 0 })
    const linked = await createProject({})
    await git(root, "worktree", "add", "-b", "linked", linked)
    const cwd = path.join(linked, "packages/app")
    const installed = await doctor(cwd)
    expect(installed.code).toBe(0)
    expect(installed.stdout).toContain("Codex —")
    expect(installed.stdout).toContain(path.relative(cwd, path.join(root, ".codex/hooks.json")))
    expect(installed.stdout).not.toContain("Codex — not installed")
    expect(installed.stdout).not.toContain("Claude Code —")
    expect(installed.stdout).not.toContain("Pi —")
    await writeFile(path.join(root, ".codex/hooks.json"), "{broken")
    const malformed = await runCli(cwd, ["doctor", "--ci"])
    expect(malformed.code).toBe(2)
    expect(malformed.stdout).toContain("error    Codex — cannot read the hooks")
    expect(malformed.stdout).not.toContain("Claude Code —")
    expect(malformed.stdout).not.toContain("Pi —")
  })

  test("installed hooks are reported with the file they are in", async () => {
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([RULE("a")]),
      "src/x.ts": "const x = 1\n",
      // The hook command resolves from here, which is what makes it ok rather than a warning.
      "node_modules/.bin/rulecast": "#!/bin/sh\necho 0.8.2\n",
    })
    await chmod(path.join(root, "node_modules/.bin/rulecast"), 0o755)
    expect(await runCli(root, ["install"])).toMatchObject({ code: 0 })
    const result = await doctor(root)
    expect(result.stdout).toContain(
      "ok       Claude Code — .claude/settings.json — runs node_modules/.bin/rulecast 0.8.2\n",
    )
  })

  /** doctor with a stub rulecast in each of `places`, in a cache home and an install directory of its own. */
  async function doctorWith(
    places: Place[],
    settings: Record<string, unknown> = {},
    versions = {},
    installedOnPath?: InstalledOnPath,
    edit: (setup: ReturnType<typeof lookupSetup>) => void = () => {},
  ) {
    const root = await createRepo({ ".rulecast-config.yaml": localConfig([RULE("a")], settings), "src/x.ts": "" })
    const setup = lookupSetup(places, root, versions)
    edit(setup)
    const env = { RULECAST_HOME: setup.home, ...lookupEnv(setup, installedOnPath) }
    expect(await runCli(root, ["install"], "", env)).toMatchObject({ code: 0 })
    return { ...(await runCli(root, ["doctor"], "", env)), setup }
  }

  test.each(LOOKUP_FIXTURES)(
    "doctor names the rulecast the hooks run: $name",
    async ({ places, runs, installedOnPath, brokenPath }) => {
      const { stdout, setup } = await doctorWith(places, {}, {}, installedOnPath, (setup) => {
        if (brokenPath) breakPathRulecast(setup)
      })
      const label = {
        project: "node_modules/.bin/rulecast",
        path: `rulecast on the PATH (${setup.file.path})`,
        installed: installedOnPath
          ? `install.sh's rulecast at ${setup.file.installed}, on the PATH`
          : `install.sh's rulecast at ${setup.file.installed}, which is not on the PATH`,
      }[runs]
      expect(stdout).toContain(`ok       Claude Code — .claude/settings.json — runs ${label} 0.8.2\n`)
    },
  )

  test("a PATH rulecast that cannot run, ahead of install.sh's directory: install.sh's runs, and is on the PATH", async () => {
    const { stdout, setup } = await doctorWith(["path", "installed"], {}, {}, "after", breakPathRulecast)
    expect(stdout).toContain(
      `ok       Claude Code — .claude/settings.json — runs install.sh's rulecast at ${setup.file.installed}, on the PATH 0.8.2\n`,
    )
  })

  test("a PATH rulecast that cannot run on this machine is none: no rules run", async () => {
    const root = await createRepo({ ".rulecast-config.yaml": localConfig([RULE("a")]), "src/x.ts": "" })
    const setup = lookupSetup(["path"], root)
    breakPathRulecast(setup)
    const env = { RULECAST_HOME: setup.home, PATH: `${setup.pathDir}:/usr/bin:/bin` }
    expect(await runCli(root, ["install"], "", env)).toMatchObject({ code: 0 })
    expect((await runCli(root, ["doctor"], "", env)).stdout).toContain("so no rules run")
  })

  describe("no rulecast can run and something else is wrong too", () => {
    /** Installed hooks, then `edit` to what they are on disk, with no rulecast anywhere it could run. */
    async function ciDoctor(edit: (root: string) => Promise<void>) {
      const root = await createRepo({ ".rulecast-config.yaml": localConfig([RULE("a")]), "src/x.ts": "" })
      const setup = lookupSetup([], root)
      const env = {
        RULECAST_HOME: setup.home,
        RULECAST_INSTALL_DIR: setup.installDir,
        PATH: `${setup.pathDir}:/usr/bin:/bin`,
      }
      expect(await runCli(root, ["install"], "", env)).toMatchObject({ code: 0 })
      await edit(root)
      const { stdout } = await runCli(root, ["doctor", "--ci"], "", env)
      return { stdout, setup }
    }

    const CAN_NOT_RUN = (dir: string) =>
      `error    Claude Code — .claude/settings.json — but rulecast is not in node_modules/.bin, on the PATH or in ${dir}, so no rules run. ` +
      `Install rulecast: ${INSTALL_COMMAND}, or add it to the project (pnpm add -D @syv-ai/rulecast).`

    const setCommands = async (root: string, command: string) => {
      const settings = JSON.parse(await readFile(path.join(root, ".claude/settings.json"), "utf8"))
      for (const groups of Object.values(settings.hooks) as { hooks: { command: string }[] }[][]) {
        for (const group of groups) for (const hook of group.hooks) hook.command = command
      }
      await writeFile(path.join(root, ".claude/settings.json"), JSON.stringify(settings))
    }

    test("stale hooks: says nothing can run, then that the hooks are out of date", async () => {
      const { stdout, setup } = await ciDoctor((root) =>
        setCommands(root, '"$CLAUDE_PROJECT_DIR"/node_modules/.bin/rulecast hook claude-code'),
      )
      expect(stdout).toContain(
        `${CAN_NOT_RUN(setup.installDir)} Also: the hooks are out of date; run rulecast install here.\n`,
      )
    })

    test("a script that differs: says nothing can run, then names the script", async () => {
      const { stdout, setup } = await ciDoctor((root) =>
        writeFile(path.join(root, ".claude/hooks/rulecast.sh"), "echo edited\n"),
      )
      expect(stdout).toContain(
        `${CAN_NOT_RUN(setup.installDir)} Also: .claude/hooks/rulecast.sh is out of date; run rulecast install here.\n`,
      )
    })

    test("a missing script stays first, since every hook fails, and the missing rulecast is said too", async () => {
      const { stdout, setup } = await ciDoctor((root) => rm(path.join(root, ".claude/hooks/rulecast.sh")))
      expect(stdout).toContain(
        "error    Claude Code — .claude/settings.json — but .claude/hooks/rulecast.sh is missing, so every hook fails; run rulecast install here. " +
          `And rulecast is not in node_modules/.bin, on the PATH or in ${setup.installDir}, so no rules run. ` +
          `Install rulecast: ${INSTALL_COMMAND}, or add it to the project (pnpm add -D @syv-ai/rulecast).\n`,
      )
    })

    test("nothing else wrong: only the message that nothing can run", async () => {
      const { stdout, setup } = await ciDoctor(async () => {})
      expect(stdout).toContain(`${CAN_NOT_RUN(setup.installDir)}\n`)
    })
  })

  test("a hook rulecast older than minimum_rulecast_version is a warning with the command that would update it", async () => {
    const { stdout, setup } = await doctorWith(["path"], { minimum_rulecast_version: "0.8.0" }, { path: "0.1.0" })
    const before = await readdir(setup.home, { recursive: true })
    expect(stdout).toContain(
      `warning  Claude Code — .claude/settings.json — runs rulecast on the PATH (${setup.file.path}) 0.1.0, ` +
        `older than minimum_rulecast_version 0.8.0; install a newer one: ${INSTALL_COMMAND}, or update the global npm install\n`,
    )
    // doctor says what to run, and runs nothing: the cache is as it was.
    expect(await readdir(setup.home, { recursive: true })).toEqual(before)
    // A minimum newer than this rulecast: the install command of that release.
    const newer = await doctorWith(["path"], { minimum_rulecast_version: "99.0.0" }, { path: "0.1.0" })
    expect(newer.stdout).toContain(
      `older than minimum_rulecast_version 99.0.0; install a newer one: ${pinnedInstallCommand("99.0.0")}, or update the global npm install\n`,
    )
    // install.sh's, off the PATH: the install command alone.
    const installed = await doctorWith(["installed"], { minimum_rulecast_version: "0.8.0" }, { installed: "0.1.0" })
    expect(installed.stdout).toContain(
      `older than minimum_rulecast_version 0.8.0; install a newer one: ${INSTALL_COMMAND}\n`,
    )
    // install.sh's, found on the PATH: still install.sh's, so the install command alone.
    const onPath = await doctorWith(
      ["installed"],
      { minimum_rulecast_version: "0.8.0" },
      { installed: "0.1.0" },
      "after",
    )
    expect(onPath.stdout).toContain(
      `runs install.sh's rulecast at ${onPath.setup.file.installed}, on the PATH 0.1.0, older than minimum_rulecast_version 0.8.0; ` +
        `install a newer one: ${INSTALL_COMMAND}\n`,
    )
    // A global npm install ahead of install.sh's directory on the PATH: install.sh would put a newer
    // one behind it, and the hooks would still run this one.
    const ahead = await doctorWith(
      ["path", "installed"],
      { minimum_rulecast_version: "0.8.0" },
      { path: "0.1.0", installed: "0.1.0" },
      "after",
    )
    expect(ahead.stdout).toContain(
      `runs rulecast on the PATH (${ahead.setup.file.path}) 0.1.0, older than minimum_rulecast_version 0.8.0; ` +
        `update the global npm install: npm install -g @syv-ai/rulecast. It comes before ${ahead.setup.installDir} on the PATH, so install.sh's would not run\n`,
    )
    // install.sh's directory first on the PATH, and empty: what install.sh puts there runs first.
    const behind = await doctorWith(["path"], { minimum_rulecast_version: "0.8.0" }, { path: "0.1.0" }, "before")
    expect(behind.stdout).toContain(
      `older than minimum_rulecast_version 0.8.0; install a newer one: ${INSTALL_COMMAND}, or update the global npm install\n`,
    )
    // A devDependency is updated where it came from.
    const local = await doctorWith(["project"], { minimum_rulecast_version: "0.8.0" }, { project: "0.1.0" })
    expect(local.stdout).toContain("older than minimum_rulecast_version 0.8.0; update @syv-ai/rulecast in package.json")
  })

  test("an install from before the Bash hooks names what is missing, and install fixes it", async () => {
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([RULE("a")]),
      "src/x.ts": "const x = 1\n",
      "node_modules/.bin/rulecast": "#!/bin/sh\nexit 0\n",
    })
    await chmod(path.join(root, "node_modules/.bin/rulecast"), 0o755)
    expect(await runCli(root, ["install"])).toMatchObject({ code: 0 })
    const file = path.join(root, ".claude/settings.json")
    const settings = JSON.parse(await readFile(file, "utf8"))
    for (const event of ["PreToolUse", "PostToolUse"]) {
      settings.hooks[event] = settings.hooks[event].filter((group: { matcher: string }) => group.matcher !== "Bash")
    }
    delete settings.hooks.PostToolUseFailure
    await writeFile(file, JSON.stringify(settings))
    expect((await doctor(root)).stdout).toContain(
      "warning  Claude Code — .claude/settings.json — but hooks for Read, Bash missing; run rulecast install here",
    )
    expect(await runCli(root, ["install"])).toMatchObject({ code: 0 })
    expect((await doctor(root)).stdout).toContain("ok       Claude Code — .claude/settings.json")
  })

  test("an old rulecast is named with the other problems, not only when there are none", async () => {
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([RULE("a")], { minimum_rulecast_version: "0.8.0" }),
      "src/x.ts": "",
    })
    const setup = lookupSetup(["path"], root, { path: "0.1.0" })
    const env = { RULECAST_HOME: setup.home, ...lookupEnv(setup) }
    expect(await runCli(root, ["install"], "", env)).toMatchObject({ code: 0 })
    const file = path.join(root, ".claude/settings.json")
    const settings = JSON.parse(await readFile(file, "utf8"))
    settings.hooks.Stop[0].hooks[0].timeout = 1
    await writeFile(file, JSON.stringify(settings))
    expect((await runCli(root, ["doctor"], "", env)).stdout).toContain(
      "warning  Claude Code — .claude/settings.json — but the hooks are out of date; run rulecast install here. " +
        `Also: it runs rulecast on the PATH (${setup.file.path}) 0.1.0, older than minimum_rulecast_version 0.8.0; ` +
        `install a newer one: ${INSTALL_COMMAND}, or update the global npm install\n`,
    )
  })

  test("a missing script fails every shared hook; personal hooks on another command beside them run twice", async () => {
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([RULE("a")]),
      "src/x.ts": "const x = 1\n",
      "node_modules/.bin/rulecast": "#!/bin/sh\nexit 0\n",
    })
    await chmod(path.join(root, "node_modules/.bin/rulecast"), 0o755)
    expect(await runCli(root, ["install"])).toMatchObject({ code: 0 })
    await rm(path.join(root, ".claude/hooks/rulecast.sh"))
    // The personal file still runs 0.10's inline command, which needs no script.
    const personal = JSON.parse(await readFile(path.join(root, ".claude/settings.json"), "utf8"))
    for (const groups of Object.values(personal.hooks) as { hooks: { command: string }[] }[][]) {
      for (const group of groups)
        for (const hook of group.hooks)
          hook.command = '"$CLAUDE_PROJECT_DIR"/node_modules/.bin/rulecast hook claude-code'
    }
    await writeFile(path.join(root, ".claude/settings.local.json"), JSON.stringify(personal))
    // Only the shared file is the shared hooks' state; the personal one is judged on its own.
    const output = (await doctor(root)).stdout
    expect(output).toContain(
      "error    Claude Code — .claude/settings.json — but .claude/hooks/rulecast.sh is missing, so every hook fails; run rulecast uninstall --scope personal here, then rulecast install here\n",
    )
    expect(output).toContain("hooks twice")
  })

  test("a settings file that is not JSON is reported on the hooks line, and the report goes on", async () => {
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([RULE("a")]),
      "src/x.ts": "const x = 1\n",
      "node_modules/.bin/rulecast": "#!/bin/sh\nexit 0\n",
    })
    await chmod(path.join(root, "node_modules/.bin/rulecast"), 0o755)
    expect(await runCli(root, ["install"])).toMatchObject({ code: 0 })
    await writeFile(path.join(root, ".claude/settings.json"), "{ not json")
    const result = await doctor(root)
    expect(result.code).toBe(0)
    expect(result.stdout).toMatch(
      /warning {2}Claude Code — cannot read the hooks: \.claude\/settings\.json: .+; fix it, then run rulecast install here\n/,
    )
    expect(result.stdout).toContain("\ndry run\n")
  })

  test("hooks missing in the shared file, and personal ones beside them: both said, install refused until one goes", async () => {
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([RULE("a")]),
      "src/x.ts": "const x = 1\n",
      "node_modules/.bin/rulecast": "#!/bin/sh\nexit 0\n",
    })
    await chmod(path.join(root, "node_modules/.bin/rulecast"), 0o755)
    expect(await runCli(root, ["install"])).toMatchObject({ code: 0 })
    const file = path.join(root, ".claude/settings.json")
    const settings = JSON.parse(await readFile(file, "utf8"))
    delete settings.hooks.PostToolUseFailure
    await writeFile(file, JSON.stringify(settings))
    const stop = '"$CLAUDE_PROJECT_DIR"/node_modules/.bin/rulecast hook claude-code'
    const personal = { hooks: { Stop: [{ hooks: [{ type: "command", command: stop, timeout: 70 }] }] } }
    await writeFile(path.join(root, ".claude/settings.local.json"), JSON.stringify(personal))
    const output = (await doctor(root)).stdout
    expect(output).toContain(
      "warning  Claude Code — .claude/settings.json — but hooks for Read, Bash missing; run rulecast uninstall --scope personal here, then rulecast install here\n",
    )
    expect(output).toContain("hooks twice")
    // Both files run rulecast for the same sessions: install refuses until one goes.
    expect((await runCli(root, ["install"])).code).toBe(2)
    await runCli(root, ["uninstall", "--scope", "personal"])
    const install = await runCli(root, ["install"])
    expect(install.stdout).toContain("installed Claude Code hooks in .claude/settings.json: PostToolUseFailure (Read)")
    expect((await doctor(root)).stdout).toContain("ok       Claude Code — .claude/settings.json")
  })

  /** A project with rulecast in node_modules and the hooks installed, so only the hook files decide. */
  async function installed() {
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([RULE("a")]),
      "src/x.ts": "const x = 1\n",
      "node_modules/.bin/rulecast": "#!/bin/sh\necho 0.8.2\n",
    })
    await chmod(path.join(root, "node_modules/.bin/rulecast"), 0o755)
    expect(await runCli(root, ["install"])).toMatchObject({ code: 0 })
    return root
  }

  test("settings committed without the script is an error: every hook fails", async () => {
    const root = await installed()
    await rm(path.join(root, ".claude/hooks/rulecast.sh"))
    const result = await doctor(root)
    expect(result.stdout).toContain(
      "error    Claude Code — .claude/settings.json — but .claude/hooks/rulecast.sh is missing, so every hook fails; run rulecast install here\n",
    )
    expect(result.code).toBe(2)
    expect(await runCli(root, ["install"])).toMatchObject({ code: 0 })
    expect((await doctor(root)).stdout).toContain("ok       Claude Code — .claude/settings.json — runs")
  })

  test("a script that differs from what install writes is a warning", async () => {
    const root = await installed()
    await writeFile(path.join(root, ".claude/hooks/rulecast.sh"), "#!/bin/sh\nexit 0\n")
    const result = await doctor(root)
    expect(result.stdout).toContain(
      "warning  Claude Code — .claude/settings.json — but .claude/hooks/rulecast.sh is out of date; run rulecast install here\n",
    )
    expect(result.code).toBe(0)
  })

  test("0.10's settings and no script: the hooks are out of date, and nothing worse, even under --ci", async () => {
    const root = await installed()
    await rm(path.join(root, ".claude/hooks"), { recursive: true })
    const file = path.join(root, ".claude/settings.json")
    const older = '"$CLAUDE_PROJECT_DIR"/node_modules/.bin/rulecast hook claude-code'
    const text = await readFile(file, "utf8")
    await writeFile(file, text.replaceAll(JSON.stringify(HOOK_COMMAND), JSON.stringify(older)))
    for (const args of [[], ["--ci"]]) {
      const result = await runCli(root, ["doctor", ...args])
      expect(result.stdout).toContain(
        "warning  Claude Code — .claude/settings.json — but the hooks are out of date; run rulecast install here\n",
      )
      expect(result.stdout).not.toContain("rulecast.sh")
      expect(result.stdout).not.toMatch(/error {4}Claude Code/)
    }
  })

  test("hooks installed but pointing at a rulecast nothing can find are a warning", async () => {
    // How a repository that *is* rulecast looks: no node_modules/.bin/rulecast, nothing on the
    // PATH, hooks written into settings and silently doing nothing on every event.
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([RULE("a")]),
      "src/x.ts": "const x = 1\n",
    })
    expect(await runCli(root, ["install"])).toMatchObject({ code: 0 })
    const result = await doctor(root)
    // The install directory is this machine's ~/.local/bin: the doctor here runs with the real HOME.
    expect(result.stdout).toMatch(
      /warning {2}Claude Code — \.claude\/settings\.json — but rulecast is not in node_modules\/\.bin, on the PATH or in \/.+\/\.local\/bin, so no rules run\. /,
    )
    expect(result.stdout).toContain(
      `Install rulecast: ${INSTALL_COMMAND}, or add it to the project (pnpm add -D @syv-ai/rulecast).\n`,
    )
    // A warning, not an error: the installation is wrong, not broken beyond use.
    expect(result.code).toBe(0)
  })

  test("a rulecast on the PATH runs the hooks, but npx's own temporary one does not", async () => {
    // The setup docs run `npx @syv-ai/rulecast doctor`, and npx puts its own bin on the PATH of what
    // it runs. The hooks never run under npx, so that rulecast is not one they will find (#1, plan 21).
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([RULE("a")]),
      "src/x.ts": "const x = 1\n",
      "npm-cache/_npx/0123abcd/node_modules/.bin/rulecast": "#!/bin/sh\nexit 0\n",
      "global/bin/rulecast": "#!/bin/sh\nexit 0\n",
    })
    await chmod(path.join(root, "npm-cache/_npx/0123abcd/node_modules/.bin/rulecast"), 0o755)
    await chmod(path.join(root, "global/bin/rulecast"), 0o755)
    expect(await runCli(root, ["install"])).toMatchObject({ code: 0 })
    const npx = { ...testEnv, PATH: `${path.join(root, "npm-cache/_npx/0123abcd/node_modules/.bin")}:/usr/bin:/bin` }
    expect((await runCli(root, ["doctor"], "", npx)).stdout).toContain("so no rules run")
    // bunx, yarn dlx, and the node_modules/.bin a runner such as pnpm exec puts first: the hook
    // looks only in the project's own node_modules, so none of them counts either.
    for (const bin of [
      "tmp/bunx-501-rulecast/node_modules/.bin",
      "tmp/xfs-1a2b/dlx-4242/node_modules/.bin",
      "node_modules/.bin",
    ]) {
      await mkdir(path.join(root, "elsewhere", bin), { recursive: true })
      await writeFile(path.join(root, "elsewhere", bin, "rulecast"), "#!/bin/sh\nexit 0\n")
      await chmod(path.join(root, "elsewhere", bin, "rulecast"), 0o755)
      const runner = { ...testEnv, PATH: `${path.join(root, "elsewhere", bin)}:/usr/bin:/bin` }
      expect((await runCli(root, ["doctor"], "", runner)).stdout, bin).toContain("so no rules run")
    }
    const global = { ...testEnv, PATH: `${path.join(root, "global/bin")}:/usr/bin:/bin` }
    expect((await runCli(root, ["doctor"], "", global)).stdout).toContain(
      "ok       Claude Code — .claude/settings.json",
    )
  })

  /** AIP: an always_run hook wrapped by a rule with no filter runs its whole-project tool on every change. */
  describe("a hook rule whose hook does not get its files", () => {
    const preCommit = (keys: string) =>
      `repos:\n  - repo: local\n    hooks:\n      - id: mypy-check\n        name: mypy\n        entry: uv run mypy app/\n        language: system\n${keys}`
    const ALWAYS = "        always_run: true\n        pass_filenames: false\n"
    const rule = (extra: Record<string, unknown> = {}) => ({
      id: "mypy",
      name: "mypy",
      detect: { hook: { "pre-commit": "mypy-check" } },
      message: "{{message}}",
      ...extra,
    })
    /** A prek in node_modules/.bin that passes, so the environment and the dry run are clean. */
    async function repo(keys: string, extra: Record<string, unknown> = {}): Promise<string> {
      const root = await createRepo({
        ".rulecast-config.yaml": localConfig([rule(extra)]),
        ".pre-commit-config.yaml": preCommit(keys),
        "node_modules/.bin/prek": "#!/bin/sh\necho 'mypy....Passed'\n",
        "app/main.py": "x = 1\n",
      })
      await chmod(path.join(root, "node_modules/.bin/prek"), 0o755)
      return root
    }

    test("warns, naming the types the hook cares about, and exits 0; quiet once the rule has them", async () => {
      const result = await doctor(await repo(`${ALWAYS}        types_or: [ts, tsx]\n`))
      expect(result.stdout).toContain(
        "  warning  mypy — runs mypy-check on every change, docs included; its hook only cares about TypeScript or TSX files; " +
          "add `types_or: [ts, tsx]` to the rule to run it only then\n",
      )
      expect(result.code).toBe(0)
      const filtered = await doctor(await repo(`${ALWAYS}        types_or: [ts, tsx]\n`, { types_or: ["ts", "tsx"] }))
      expect(filtered.stdout).not.toContain("on every change")
    })

    // AKA lead, 0.16.0: the rule selected every file, so `rulecast list` and the stop took Markdown
    // to a Python hook. The detector now narrows; doctor tells the rule to say so itself.
    test("a hook that gets its files: the rule is told to take its filter, as information", async () => {
      const { stdout, code } = await doctor(await repo("        types: [python]\n"))
      expect(stdout).toContain(
        "  info     mypy — selects every file, but its hook mypy-check is only given Python files; " +
          "add `types: [python]` to the rule so it selects the same\n",
      )
      expect(code).toBe(0)
      const filtered = await doctor(await repo("        types: [python]\n", { types: ["python"] }))
      expect(filtered.stdout).not.toContain("selects every file")
    })

    test("a pass_filenames: false hook: the rule is told the hook runs when those files change", async () => {
      const { stdout } = await doctor(await repo("        pass_filenames: false\n        types: [python]\n"))
      expect(stdout).toContain(
        "  info     mypy — selects every file, but its hook mypy-check only runs when a Python file changed; " +
          "add `types: [python]` to the rule so it selects the same\n",
      )
    })

    test("types: [python] (AIP): the rule is told to take the hook's types", async () => {
      const { stdout } = await doctor(await repo(`${ALWAYS}        types: [python]\n`))
      expect(stdout).toContain(
        "  warning  mypy — runs mypy-check on every change, docs included; its hook only cares about Python files; " +
          "add `types: [python]` to the rule to run it only then\n",
      )
      const filtered = await doctor(await repo(`${ALWAYS}        types: [python]\n`, { types: ["python"] }))
      expect(filtered.stdout).not.toContain("on every change")
    })

    test("a filter a rule can't match is said tag by tag, and a partly matched one says what is left out", async () => {
      const text = await doctor(await repo(`${ALWAYS}        types: [text]\n`))
      expect(text.stdout).toContain(
        "  warning  mypy — runs mypy-check on every change, docs included; its hook's filter, types [text], can't be matched " +
          "by a rule (text: pre-commit decides text from a file's content); add `files` or `types_or` to the rule naming the files it checks\n",
      )
      const partly = await doctor(await repo(`${ALWAYS}        types_or: [ts, dockerfile]\n        files: ^app/\n`))
      expect(partly.stdout).toContain(
        "  warning  mypy — runs mypy-check on every change, docs included; its hook only cares about files matching ^app/, " +
          "narrowed further by types_or [ts, dockerfile], which a rule can't match (dockerfile: rulecast has no such file type); " +
          'add `files: "^app/"` to the rule to run it only then\n',
      )
    })

    test("a remote always_run hook whose manifest isn't on disk: its filter is unknown", async () => {
      vi.stubEnv("XDG_CACHE_HOME", "/nonexistent-cache")
      vi.stubEnv("PRE_COMMIT_HOME", "")
      vi.stubEnv("PREK_HOME", "")
      const root = await createRepo({
        ".rulecast-config.yaml": localConfig([rule()]),
        ".pre-commit-config.yaml":
          "repos:\n  - repo: https://github.com/example/none\n    rev: v1\n    hooks:\n      - id: mypy-check\n        always_run: true\n",
        "node_modules/.bin/prek": "#!/bin/sh\necho 'mypy....Passed'\n",
      })
      await chmod(path.join(root, "node_modules/.bin/prek"), 0o755)
      expect((await doctor(root)).stdout).toContain(
        "  warning  mypy — runs mypy-check on every change, docs included, and the hook's manifest isn't on disk, so its " +
          "filter is unknown; add `files` or `types_or` to the rule naming the files it checks\n",
      )
    })

    test("a hook whose filter takes in the whole project runs on every change there", async () => {
      const root = await createRepo({
        "backend/.rulecast-config.yaml": localConfig([rule()]),
        ".pre-commit-config.yaml": preCommit(`${ALWAYS}        files: ^backend/\n`),
        "node_modules/.bin/prek": "#!/bin/sh\necho 'mypy....Passed'\n",
        "backend/main.py": "x = 1\n",
      })
      await chmod(path.join(root, "node_modules/.bin/prek"), 0o755)
      const { stdout } = await doctor(path.join(root, "backend"))
      expect(stdout).toContain(
        "  warning  mypy — runs mypy-check on every change, docs included, and the hook's files and types take in every " +
          "file in this project; add `files` or `types_or` to the rule naming the files it checks\n",
      )
    })

    test("a files regex is suggested as the rule's files", async () => {
      const { stdout } = await doctor(await repo(`${ALWAYS}        files: ^app/\n`))
      expect(stdout).toContain(
        "  warning  mypy — runs mypy-check on every change, docs included; its hook only cares about files matching ^app/; " +
          'add `files: "^app/"` to the rule to run it only then\n',
      )
    })

    test("a hook that names nothing: it runs on every change, and the rule should name what it checks", async () => {
      const { stdout } = await doctor(await repo(ALWAYS))
      expect(stdout).toContain(
        "  warning  mypy — runs mypy-check on every change, docs included, and the hook names no files or types; " +
          "add `files` or `types_or` to the rule naming the files it checks\n",
      )
    })

    test("silent for a hook pre-commit filters itself: it gets its files, or pass_filenames: false with types", async () => {
      expect((await doctor(await repo("        types: [python]\n"))).stdout).not.toContain("on every change")
      const typed = await doctor(await repo("        pass_filenames: false\n        types: [python]\n"))
      expect(typed.stdout).not.toContain("on every change")
      const bare = await doctor(await repo("        pass_filenames: false\n"))
      expect(bare.stdout).toContain("  warning  mypy — runs mypy-check on every change, docs included, and the hook")
    })

    test("lefthook: a job with no files template, by its glob when it has one", async () => {
      const dump = JSON.stringify({
        "pre-commit": {
          jobs: [
            { name: "mypy", run: "uv run mypy app/", glob: ["*.py", "*.pyi"] },
            { name: "bare", run: "uv run mypy app/" },
            { name: "given", run: "ruff check {staged_files}" },
          ],
        },
      })
      const lefthook = (id: string, job: string) => ({
        id,
        name: id,
        detect: { hook: { lefthook: `pre-commit/${job}` } },
        message: "{{message}}",
      })
      const root = await createRepo({
        ".rulecast-config.yaml": localConfig([
          lefthook("mypy", "mypy"),
          lefthook("bare", "bare"),
          lefthook("given", "given"),
        ]),
        "lefthook.yml": "pre-commit:\n  jobs: []\n",
        "node_modules/.bin/lefthook": `#!/bin/sh\ncat <<'OUT'\n${dump}\nOUT\n`,
      })
      await chmod(path.join(root, "node_modules/.bin/lefthook"), 0o755)
      const { stdout } = await doctor(root)
      expect(stdout).toContain(
        "  warning  mypy — runs pre-commit/mypy on every change, docs included; its hook only cares about files matching *.py or *.pyi; " +
          'add `files: "^.*\\\\.py$|^.*\\\\.pyi$"` to the rule to run it only then\n',
      )
      expect(stdout).toContain("  warning  bare — runs pre-commit/bare on every change, docs included, and the hook")
      expect(stdout).not.toContain("given — runs")
    })
  })

  /** #29: what a fresh environment gets wrong, checked as the hooks and `rulecast run --from-ref` meet it. */
  describe("--ci", () => {
    const ci = (cwd: string, ...args: string[]) => runCli(cwd, ["doctor", "--ci", ...args])
    const ciLines = (stdout: string) => stdout.slice(stdout.indexOf("\nci\n"), stdout.indexOf("\ndry run\n"))

    test("a pinned repo the hooks would not find fails, and doctor does not fetch it, so a retry fails too", async () => {
      const repo = await createRuleRepo([{ tag: "v1.0.0", files: { ".rulecast-rules.yaml": MANIFEST } }])
      const root = await createRepo({
        ".rulecast-config.yaml": stringify({ repos: [{ repo, rev: "v1.0.0", rules: [{ id: "demo/no-print" }] }] }),
        "a.py": "x = 1\n",
      })
      const missing = `error    ${repo}@v1.0.0 not in the cache — hooks never fetch, so 1 rule would not run; run rulecast install before the agent starts`
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await ci(root)
        expect(ciLines(result.stdout)).toContain(missing)
        expect(result.code).toBe(2)
      }
      expect(await runCli(root, ["install"])).toMatchObject({ code: 0 })
      const installed = await ci(root)
      expect(installed.stdout).toContain(".rulecast-config.yaml — 1 rule, 0 errors")
      expect(ciLines(installed.stdout)).toContain("ok       rule repos cached")
      // Without --ci doctor fetches what is missing: at a desk that is enough.
      expect((await doctor(root)).stdout).not.toContain("\nci\n")
    })

    test("hooks installed but unrunnable are an error, a warning without --ci", async () => {
      const root = await createRepo({ ".rulecast-config.yaml": localConfig([RULE("a")]), "src/x.ts": "const x = 1\n" })
      expect(await runCli(root, ["install"])).toMatchObject({ code: 0 })
      const result = await ci(root)
      expect(result.stdout).toContain("error    Claude Code — .claude/settings.json")
      expect(result.code).toBe(2)
      expect((await doctor(root)).stdout).toContain("warning  Claude Code — .claude/settings.json")
    })

    test("a committed guard without node_modules runs a rulecast on the PATH; with neither, --ci fails", async () => {
      // A global install is what a project without a package.json has (plan 21).
      const root = await createRepo({
        ".rulecast-config.yaml": localConfig([RULE("a")]),
        "src/x.ts": "const x = 1\n",
        "node_modules/.bin/rulecast": "",
      })
      expect(await runCli(root, ["install"])).toMatchObject({ code: 0 })
      await rm(path.join(root, "node_modules"), { recursive: true })
      const bin = await createProject({ rulecast: "#!/bin/sh\n" })
      await chmod(path.join(bin, "rulecast"), 0o755)
      vi.stubEnv("PATH", `${bin}:/usr/bin:/bin`)
      const global = await ci(root)
      expect(global.stdout).toContain(
        `ok       Claude Code — .claude/settings.json — runs rulecast on the PATH (${path.join(bin, "rulecast")})\n`,
      )
      vi.stubEnv("PATH", "/usr/bin:/bin")
      const neither = await ci(root)
      expect(neither.stdout).toMatch(/error {4}Claude Code — \.claude\/settings\.json — but rulecast is not in/)
      expect(neither.code).toBe(2)
    })

    test("hooks not installed at all stay a warning: a CI job may only run rulecast run", async () => {
      const root = await createRepo({ ".rulecast-config.yaml": localConfig([RULE("a")]), "src/x.ts": "const x = 1\n" })
      const result = await ci(root)
      expect(result.stdout).toContain("warning  Claude Code — not installed")
      expect(result.code).toBe(0)
    })

    test("an attended mode under --ci is a warning", async () => {
      const root = await createRepo({ ".rulecast-config.yaml": localConfig([RULE("a")]), "src/x.ts": "const x = 1\n" })
      const attended = ciLines(
        (await runCli(root, ["doctor", "--ci"], "", { ...testEnv, RULECAST_MODE: "attended" })).stdout,
      )
      expect(attended).toContain("warning  mode — attended — from RULECAST_MODE=attended")
      const unattended = ciLines((await runCli(root, ["doctor"], "", { ...testEnv, CI: "true" })).stdout)
      expect(unattended).toContain("ok       mode — unattended — detected from CI=true")
    })

    test("a shallow clone warns, and --from-ref a ref it cannot reach is an error naming fetch-depth", async () => {
      const origin = await createRepo({
        ".rulecast-config.yaml": localConfig([RULE("a")]),
        "src/x.ts": "const x = 1\n",
      })
      await writeFile(path.join(origin, "src/x.ts"), "const x = 2\n")
      await git(origin, "commit", "-q", "-am", "second")
      const root = path.join(await createProject({}), "clone")
      await git(path.dirname(root), "clone", "-q", "--depth", "1", `file://${origin}`, root)

      const shallow = await ci(root)
      expect(ciLines(shallow.stdout)).toContain(
        "warning  shallow clone — rulecast run --from-ref needs full history (actions/checkout: fetch-depth: 0)",
      )
      const unreachable = await ci(root, "--from-ref", "origin/elsewhere")
      expect(ciLines(unreachable.stdout)).toMatch(
        /error {4}rulecast run --from-ref origin\/elsewhere — .*fetch-depth: 0/,
      )
      expect(unreachable.code).toBe(2)

      expect(ciLines((await ci(origin, "--from-ref", "main")).stdout)).toContain("ok       merge base with main")
      expect(ciLines((await ci(origin)).stdout)).toContain("ok       full history")
    })

    test("CI in the environment implies it; without it there is no ci section", async () => {
      const root = await createRepo({ ".rulecast-config.yaml": localConfig([RULE("a")]), "src/x.ts": "const x = 1\n" })
      expect((await runCli(root, ["doctor"], "", { ...testEnv, CI: "true" })).stdout).toContain("\nci\n")
      expect((await runCli(root, ["doctor"], "", { ...testEnv, CI: "false" })).stdout).not.toContain("\nci\n")
      expect((await runCli(root, ["doctor"], "", { ...testEnv, RULECAST_MODE: "unattended" })).stdout).not.toContain(
        "\nci\n",
      )
    })
  })

  describe("the dry run", () => {
    test("a rule that matches reports the file and the match count", async () => {
      const root = await createRepo({
        ".rulecast-config.yaml": localConfig([RULE("a")]),
        "src/x.ts": "const forbidden = 1\nconst y = forbidden\n",
      })
      const result = await doctor(root)
      expect(result.stdout).toContain("dry run\n")
      expect(result.stdout).toContain("ok       a — tried src/x.ts (1 of 1 matching file): 2 matches")
      expect(result.code).toBe(0)
    })

    test("a rule that selects a file but matches nothing says no match", async () => {
      const root = await createRepo({
        ".rulecast-config.yaml": localConfig([RULE("a")]),
        "src/x.ts": "const y = 1\n",
      })
      expect((await doctor(root)).stdout).toContain("ok       a — tried src/x.ts (1 of 1 matching file): no match")
    })

    test("one match is singular", async () => {
      const root = await createRepo({
        ".rulecast-config.yaml": localConfig([RULE("a")]),
        "src/x.ts": "const forbidden = 1\n",
      })
      expect((await doctor(root)).stdout).toContain("ok       a — tried src/x.ts (1 of 1 matching file): 1 match")
    })

    test("says it tried one of the matching files, and how to check them all", async () => {
      const root = await createRepo({
        ".rulecast-config.yaml": localConfig([
          { id: "a", name: "A", files: "\\.ts$", detect: { regex: { pattern: "print" } }, message: "m" },
        ]),
        "src/x.ts": "const x = 1\n",
        "src/y.ts": "print()\n",
        "src/z.ts": "print()\n",
      })
      const result = await doctor(root)
      expect(result.stdout).toContain("ok       a — tried src/x.ts (1 of 3 matching files): no match")
      expect(result.stdout).toContain("the dry run tries one file per rule; rulecast run --all-files checks them all")
    })

    test("a disabled rule says so and is not run", async () => {
      const root = await createRepo({
        ".rulecast-config.yaml": localConfig([
          { id: "a", name: "A", files: "\\.ts$", enabled: false, detect: { regex: { pattern: "x" } }, message: "m" },
        ]),
        "src/x.ts": "const x = 1\n",
      })
      const result = await doctor(root)
      expect(result.stdout).toContain("skipped  a — disabled")
      expect(result.stdout).not.toContain("tried")
    })

    test("a rule no file in the project matches is a warning, not a failure", async () => {
      const root = await createRepo({
        ".rulecast-config.yaml": localConfig([{ ...RULE("a"), files: "^nowhere/" }]),
        "src/x.ts": "const forbidden = 1\n",
      })
      const result = await doctor(root)
      expect(result.stdout).toContain("warning  a — no file in the project matches this rule")
      expect(result.code).toBe(0)
    })

    test("a rule whose detector fails is an error naming the rule, and exits 2", async () => {
      const root = await createRepo({
        ".rulecast-config.yaml": localConfig([
          {
            id: "bad",
            name: "Bad",
            files: "\\.ts$",
            detect: { command: { run: ["./bad.sh", "{{files}}"] } },
            message: "{{file}}:{{line}} bad.",
          },
        ]),
        "src/x.ts": "const x = 1\n",
        "bad.sh": "#!/bin/sh\necho 'not json'\n",
      })
      await chmod(path.join(root, "bad.sh"), 0o755)
      const result = await doctor(root)
      expect(result.stdout).toMatch(/error {4}bad — /)
      // The dry run's error is counted alongside the hooks warning.
      expect(result.stdout).toContain("1 error, 1 warning")
      expect(result.code).toBe(2)
    })

    test("a touch rule has nothing to run", async () => {
      const root = await createRepo({
        ".rulecast-config.yaml": localConfig([
          { id: "ctx", name: "Context", files: "\\.ts$", stages: ["touch"], context: ["@docs/x.md"] },
        ]),
        "docs/x.md": "# X\n",
        "src/x.ts": "const x = 1\n",
      })
      const result = await doctor(root)
      expect(result.stdout).toContain("ok       ctx — context only, nothing to run")
      expect(result.code).toBe(0)
    })

    test("touch context that fits in one message is ok", async () => {
      const root = await createRepo({
        ".rulecast-config.yaml": localConfig([
          { id: "ctx", name: "Context", files: "\\.ts$", stages: ["touch"], context: ["@docs/x.md"] },
        ]),
        "docs/x.md": "# X\n",
        "src/x.ts": "const x = 1\n",
      })
      expect((await doctor(root)).stdout).toContain(
        "touch context\n  ok       every file's touch context fits in one message",
      )
    })

    test("touch rules whose context a file's first open cannot hold are a warning naming what is cut (#69)", async () => {
      const section = (name: string) => `## ${name}\n${"word ".repeat(700)}\n`
      const root = await createRepo({
        ".rulecast-config.yaml": localConfig([
          {
            id: "broad",
            name: "Broad",
            files: "\\.ts$",
            stages: ["touch"],
            context: ["@docs/a.md#one", "@docs/a.md#two", "@docs/a.md#three"],
          },
          { id: "narrow", name: "Narrow", files: "^src/run/", stages: ["touch"], context: ["@docs/a.md#four"] },
        ]),
        "docs/a.md": `# A\n${section("One")}${section("Two")}${section("Three")}${section("Four")}`,
        "src/run/x.ts": "const x = 1\n",
        "src/y.ts": "const y = 1\n",
      })
      const { stdout, code } = await doctor(root)
      const warning = stdout.split("\n").find((text) => text.includes("src/run/x.ts"))
      expect(warning).toMatch(/^ {2}warning {2}src\/run\/x\.ts — the first open sends the context of 2 touch rules/)
      // The narrow rule's section goes first, so what is cut is the broad rule's.
      expect(warning).toContain("docs/a.md#three would be named, not sent")
      expect(warning).not.toContain("#four")
      expect(warning).toContain("(broad, narrow)")
      expect(code).toBe(0)
    })

    test("touch context shares the message with other configs that send context for the same file, as the hook divides it (#69)", async () => {
      // Each section alone fits one message; the hook gives each config half of it.
      const section = `## One\n${"word ".repeat(1000)}\n`
      const root = await createRepo({
        ".rulecast-config.yaml": localConfig([
          { id: "root-ctx", name: "Root", files: "^pkg/", stages: ["touch"], context: ["@docs/a.md#one"] },
        ]),
        "docs/a.md": `# A\n${section}`,
        "pkg/.rulecast-config.yaml": localConfig([
          { id: "pkg-ctx", name: "Pkg", files: "\\.ts$", stages: ["touch"], context: ["@docs/b.md#one"] },
        ]),
        "pkg/docs/b.md": `# B\n${section}`,
        "pkg/x.ts": "const x = 1\n",
        "other/y.ts": "const y = 1\n",
      })
      const atRoot = (await doctor(root)).stdout
      expect(atRoot).toContain(
        "warning  pkg/x.ts — the first open sends the context of 1 touch rule, more than its share of one message holds: " +
          "pkg/.rulecast-config.yaml sends context for it too, and the message is divided among them: docs/a.md#one would be named, not sent",
      )
      const inPkg = (await doctor(path.join(root, "pkg"))).stdout
      expect(inPkg).toContain(
        "warning  x.ts — the first open sends the context of 1 touch rule, more than its share of one message holds: ",
      )
      expect(inPkg).toContain("../.rulecast-config.yaml sends context for it too")
    })

    test("--time runs each tool-backed rule over all its files against timeouts.verify_ms (#83)", async () => {
      const root = await createRepo({
        ".rulecast-config.yaml": localConfig(
          [
            {
              id: "quick",
              name: "Quick",
              files: "\\.ts$",
              detect: { command: { run: ["sh", "-c", "exit 0"] } },
              message: "{{message}}",
            },
            {
              id: "slow",
              name: "Slow",
              files: "\\.ts$",
              detect: { command: { run: ["sh", "-c", "sleep 2"] } },
              message: "{{message}}",
            },
            { id: "pattern", name: "Pattern", files: "\\.ts$", detect: { regex: { pattern: "x" } }, message: "m" },
          ],
          { timeouts: { verify_ms: 800 } },
        ),
        "src/a.ts": "const a = 1\n",
        "src/b.ts": "const b = 1\n",
      })
      const { stdout } = await runCli(root, ["doctor", "--time"])
      const timing = stdout.slice(stdout.indexOf("\ntiming\n"))
      expect(timing).toMatch(/ok {7}quick — \d+\.\d s of 0\.8 s on 2 files/)
      expect(timing).toContain(
        "warning  slow — over timeouts.verify_ms (0.8 s) on 2 files: a stop or rulecast run that hands it these files cuts it off. " +
          "Raise timeouts.verify_ms (then run rulecast install), or switch the rule off (enabled: false) and run the tool from a git hook or CI job of its own",
      )
      // An in-process detector takes milliseconds: not timed on its own.
      expect(timing).not.toMatch(/ {2}pattern — /)
      expect((await doctor(root)).stdout).not.toContain("\ntiming\n")
    })

    /** A lefthook the hook detector finds in node_modules/.bin, whose `dump` has these jobs. */
    async function lefthookRepo(
      jobs: Record<string, string>,
      rules: Record<string, unknown>[],
      settings: Record<string, unknown>,
      files: Record<string, string>,
    ): Promise<string> {
      const dump = JSON.stringify({
        "pre-commit": { jobs: Object.entries(jobs).map(([name, run]) => ({ name, run })) },
      })
      const root = await createRepo({
        ".rulecast-config.yaml": localConfig(rules, settings),
        "lefthook.yml": "pre-commit:\n  jobs: []\n",
        "node_modules/.bin/lefthook": `#!/bin/sh\ncat <<'OUT'\n${dump}\nOUT\n`,
        ...files,
      })
      await chmod(path.join(root, "node_modules/.bin/lefthook"), 0o755)
      for (const file of Object.keys(files)) if (file.endsWith(".sh")) await chmod(path.join(root, file), 0o755)
      return root
    }

    const hookRule = (id: string, job: string) => ({
      id,
      name: id,
      files: "\\.py$",
      detect: { hook: { lefthook: `pre-commit/${job}` } },
      message: "{{message}}",
    })

    const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

    test("a formatter hook past the deadline is ended with everything it started, and its files are put back (#83)", async () => {
      // The job's shell starts the formatter as a child of its own, which ending the shell alone left running.
      const root = await lefthookRepo(
        { fmt: "./fmt.sh {staged_files}" },
        [hookRule("fmt", "fmt")],
        { timeouts: { verify_ms: 700 } },
        {
          "fmt.sh": `#!/bin/sh\nsh -c 'sleep 1.5; for f in "$@"; do printf REFORMATTED > "$f"; done' _ "$@"\ntrue\n`,
          "a.py": "a = 1\n",
          "b.py": "b = 1\n",
        },
      )
      const { stdout } = await runCli(root, ["doctor", "--time"])
      expect(stdout).toContain("error    fmt — timed out after 700 ms")
      expect(stdout).toContain("warning  fmt — over timeouts.verify_ms (0.7 s) on 2 files")
      await settle(2000)
      expect(await readFile(path.join(root, "a.py"), "utf8")).toBe("a = 1\n")
      expect(await readFile(path.join(root, "b.py"), "utf8")).toBe("b = 1\n")
    })

    test("Ctrl-C during --time ends the tools, puts their files back and exits 130 (#83)", async () => {
      // Writes at once, then takes its time: interrupted while every file is rewritten.
      const root = await lefthookRepo(
        { fmt: "./fmt.sh {staged_files}" },
        [hookRule("fmt", "fmt")],
        { timeouts: { verify_ms: 20_000 } },
        {
          "fmt.sh": `#!/bin/sh\nfor f in "$@"; do printf REFORMATTED > "$f"; done\necho "$#" >> ran.log\nsleep 5\n`,
          "a.py": "a = 1\n",
          "b.py": "b = 1\n",
        },
      )
      const running = runCli(root, ["doctor", "--time"])
      // The dry run's one file, then --time's two: interrupted once the second run has started.
      const log = path.join(root, "ran.log")
      while (!(existsSync(log) && (await readFile(log, "utf8")).includes("2\n"))) await settle(50)
      process.emit("SIGINT", "SIGINT")
      const { code, stdout, stderr } = await running
      expect(code).toBe(130)
      expect(stderr).toContain("doctor interrupted")
      expect(stdout).not.toContain("touch context")
      expect(await readFile(path.join(root, "a.py"), "utf8")).toBe("a = 1\n")
      expect(await readFile(path.join(root, "b.py"), "utf8")).toBe("b = 1\n")
    }, 30_000)

    test("Ctrl-C during the run of all rules together stops it before the next hook starts (#83)", async () => {
      // Quick for the dry run's two calls and --time's two; the run of both together then takes its time.
      const job = `#!/bin/sh\necho "$0" >> calls.log\n[ "$(wc -l < calls.log)" -ge 5 ] && { touch together; sleep 8; }\ntrue\n`
      const root = await lefthookRepo(
        { one: "./job.sh", two: "./job.sh" },
        [hookRule("one", "one"), hookRule("two", "two")],
        { timeouts: { verify_ms: 30_000 } },
        { "job.sh": job, "a.py": "a = 1\n" },
      )
      const running = runCli(root, ["doctor", "--time"])
      while (!existsSync(path.join(root, "together"))) await settle(50)
      const interrupted = Date.now()
      process.emit("SIGINT", "SIGINT")
      const { code } = await running
      expect(code).toBe(130)
      expect(Date.now() - interrupted).toBeLessThan(3000)
      // The second hook never started.
      expect((await readFile(path.join(root, "calls.log"), "utf8")).trim().split("\n")).toHaveLength(5)
    }, 30_000)

    test("--time also runs every rule together, as a stop schedules them, against verify_ms (#83)", async () => {
      // Hooks run one at a time: each fits alone, the two together do not.
      const root = await lefthookRepo(
        { one: "sleep 1", two: "sleep 1" },
        [hookRule("one", "one"), hookRule("two", "two")],
        { timeouts: { verify_ms: 1500 } },
        { "a.py": "a = 1\n" },
      )
      const { stdout } = await runCli(root, ["doctor", "--time"])
      const timing = stdout.slice(stdout.indexOf("\ntiming\n"))
      expect(timing).toMatch(/ok {7}one — \d+\.\d s of 1\.5 s on 1 file/)
      expect(timing).toMatch(/ok {7}two — \d+\.\d s of 1\.5 s on 1 file/)
      expect(timing).toMatch(
        /warning {2}all 2 rules together — over timeouts\.verify_ms \(1\.5 s\) as a stop that changed every file runs them, on 1 file: (one, )?two would be cut off/,
      )
    }, 20_000)

    test("--time names a rule that fails over all its files as an error, and exits 2 (#83)", async () => {
      const root = await createRepo({
        ".rulecast-config.yaml": localConfig([
          {
            id: "picky",
            name: "Picky",
            files: "\\.py$",
            // Fine on the dry run's one file; fails on more.
            detect: {
              command: { run: ["./picky.sh", "{{files}}"], output: { lines: "gcc" }, exit_codes: { error: [3] } },
            },
            message: "{{message}}",
          },
        ]),
        "picky.sh": `#!/bin/sh\n[ "$#" -gt 1 ] && { echo 'too many files' >&2; exit 3; }\nexit 0\n`,
        "a.py": "a = 1\n",
        "b.py": "b = 1\n",
      })
      await chmod(path.join(root, "picky.sh"), 0o755)
      const { stdout, code } = await runCli(root, ["doctor", "--time"])
      expect(stdout).toMatch(/ok {7}picky — tried a\.py/)
      expect(stdout).toMatch(/error {4}picky — \d+\.\d s, then failed: .*too many files/)
      expect(code).toBe(2)
    })

    test("--time does not time a rule that cannot run here: it is counted once, where it is found (#83)", async () => {
      const root = await createRepo({
        ".rulecast-config.yaml": localConfig([
          {
            id: "gone",
            name: "Gone",
            files: "\\.py$",
            detect: { command: { run: ["no-such-tool-xyz", "{{files}}"] } },
            message: "{{message}}",
          },
        ]),
        "a.py": "a = 1\n",
      })
      const { stdout } = await runCli(root, ["doctor", "--time"])
      expect(stdout).toContain("skipped  gone — not timed: it cannot run here (see above)")
      expect(stdout).not.toContain("then failed")
      // The environment's error and the dry run's, with the uninstalled hooks' warning.
      expect(stdout).toContain("2 errors, 1 warning")
    })

    test("--time says why nothing was timed (#83)", async () => {
      const editOnly = await createRepo({
        ".rulecast-config.yaml": localConfig([
          {
            id: "edit-only",
            name: "Edit only",
            files: "\\.py$",
            stages: ["edit"],
            detect: { command: { run: ["sh", "-c", "exit 0"], output: { lines: "gcc" } } },
            message: "{{message}}",
          },
        ]),
        "a.py": "a = 1\n",
      })
      expect((await runCli(editOnly, ["doctor", "--time"])).stdout).toContain(
        "timing\n  ok       no rule runs a tool when an agent stops\n",
      )
      // Outside git the files cannot be listed: that is not "no rule runs a tool".
      const unlisted = await createProject({
        ".rulecast-config.yaml": localConfig([
          {
            id: "tool",
            name: "Tool",
            files: "\\.py$",
            detect: { command: { run: ["sh", "-c", "exit 0"], output: { lines: "gcc" } } },
            message: "{{message}}",
          },
        ]),
        "a.py": "a = 1\n",
      })
      expect((await runCli(unlisted, ["doctor", "--time"])).stdout).toContain(
        "timing\n  skipped  not timed — the project's files could not be listed (see the dry run)\n",
      )
    })

    test("a commit-msg rule is not dry-run on files: it says what runs it (#79)", async () => {
      const root = await createRepo({
        ".rulecast-config.yaml": localConfig([
          {
            id: "no-trailer",
            name: "No trailer",
            stages: ["commit-msg"],
            detect: { regex: { pattern: "Co-Authored-By" } },
            message: "trailer",
          },
        ]),
        "a.py": "a = 1\n",
      })
      const { stdout, code } = await runCli(root, ["doctor", "--time"])
      expect(stdout).toContain("ok       no-trailer — judges commit messages: rulecast run --commit-msg FILE runs it")
      expect(stdout).not.toContain("tried")
      expect(stdout).toContain("timing\n  ok       no rule runs a tool when an agent stops\n")
      expect(code).toBe(0)
    })

    test("environment and dry-run errors are counted together", async () => {
      const root = await createRepo({
        ".rulecast-config.yaml": localConfig([
          {
            id: "missing-tool",
            name: "Missing tool",
            files: "\\.ts$",
            detect: { command: { run: ["./absent.sh"] } },
            message: "{{file}}:{{line}} bad.",
          },
          {
            id: "bad-output",
            name: "Bad output",
            files: "\\.ts$",
            detect: { command: { run: ["./bad.sh", "{{files}}"] } },
            message: "{{file}}:{{line}} bad.",
          },
        ]),
        "src/x.ts": "const x = 1\n",
        "bad.sh": "#!/bin/sh\necho 'not json'\n",
      })
      await chmod(path.join(root, "bad.sh"), 0o755)
      const result = await doctor(root)
      // ./absent.sh fails the environment check and then its own dry run; ./bad.sh passes the
      // environment check and fails the dry run on its output. All three reach one summary.
      expect(result.stdout).toContain("error    ./absent.sh — no such file (missing-tool)")
      expect(result.stdout).toMatch(/error {4}missing-tool — /)
      expect(result.stdout).toMatch(/error {4}bad-output — /)
      expect(result.stdout.trimEnd().split("\n").at(-1)).toBe("3 errors, 1 warning")
      expect(result.code).toBe(2)
    })

    test("a project that is not a git repository says so instead of throwing", async () => {
      const root = await createProject({
        ".rulecast-config.yaml": localConfig([RULE("a")]),
        "src/x.ts": "const forbidden = 1\n",
      })
      const result = await doctor(root)
      expect(result.stdout).toMatch(/warning {2}not run — /)
      expect(result.code).toBe(0)
    })

    test("an llm rule is skipped, and no model is called", async () => {
      const root = await createRepo({
        ".rulecast-config.yaml": localConfig([
          {
            id: "tone",
            name: "Tone",
            files: "\\.ts$",
            stages: ["verify"],
            detect: { llm: { model: "haiku", question: "is it rude?" } },
            message: "{{file}}:{{line}} {{reason}}",
          },
        ]),
        "src/x.ts": "const x = 1\n",
      })
      await stubAgentCli(root, "claude")
      const result = await doctor(root)
      // Was "(a model call costs money)" until plan 9 Task 7: doctor now asks the detector whether
      // it is metered instead of comparing the kind to "llm", so it can no longer say what kind of
      // call it is skipping.
      expect(result.stdout).toContain("skipped  tone — llm rules are not dry-run (each run costs money)")
      expect(await readdir(path.join(root, "claude.calls"))).toEqual([])
      expect(result.code).toBe(0)
    })
  })

  test("an unknown argument is a usage error", async () => {
    const root = await createRepo({ ".rulecast-config.yaml": localConfig([RULE("a")]) })
    for (const args of [["--all-files"], ["extra"]]) {
      const result = await runCli(root, ["doctor", ...args])
      expect(result.code).toBe(2)
      expect(result.stderr).toContain("doctor:")
    }
  })

  test("with no config anywhere it says so and exits 2", async () => {
    const root = await createRepo({})
    const result = await doctor(root)
    expect(result.stdout).toContain(`home       ${TEST_HOME}`)
    expect(result.stderr).toContain("no .rulecast-config.yaml in")
    expect(result.stderr).toContain("run rulecast init")
    expect(result.code).toBe(2)
  })
})

// Conductor lead, 0.19.0: "ran but never fired" with its evidence (runs, files, since when), in
// doctor; and `expect: quiet` for a guard over code that holds today, so it stops being flagged.
describe("rulecast doctor: rules that ran and never fired", () => {
  const run = (at: string, ran: Record<string, string[]>, found: { r: string; f: string }[] = []) => {
    const files = [...new Set(Object.values(ran).flat())]
    return {
      v: 1,
      at,
      s: "s1",
      a: "main",
      ev: "edit",
      files,
      ran: Object.fromEntries(Object.entries(ran).map(([rule, each]) => [rule, each.map((f) => files.indexOf(f))])),
      found: found.map(({ r, f }) => ({ r, id: `${r}-${f}`, f, l: 1, o: "delivered" })),
      ign: [],
    }
  }
  const withLog = async (rules: Record<string, unknown>[], records: unknown[]) => {
    const root = await createRepo({ ".rulecast-config.yaml": localConfig(rules), "a.ts": "ok\n" })
    const stateDir = stateDirFor(root)
    await mkdir(stateDir, { recursive: true })
    await writeFile(path.join(stateDir, FINDINGS_LOG), records.map((each) => `${JSON.stringify(each)}\n`).join(""))
    return root
  }
  const LOG = [
    run("2026-10-01T10:00:00.000Z", { quiet: ["a.ts"], loud: ["a.ts"] }, [{ r: "loud", f: "a.ts" }]),
    run("2026-10-02T10:00:00.000Z", { quiet: ["b.ts", "a.ts"] }),
    run("2026-10-03T10:00:00.000Z", { quiet: ["c.ts"] }),
  ]
  const historyOf = (stdout: string) => stdout.split("\n\n").find((block) => block.startsWith("history")) ?? null

  test("says how often, on how many files and since when, as info", async () => {
    const root = await withLog([RULE("quiet"), RULE("loud")], LOG)
    const { stdout } = await doctor(root)
    expect(historyOf(stdout)).toBe(
      "history (findings log since 2026-10-01)\n  info     quiet — ran 3 times on 3 files since 2026-10-01, never fired",
    )
  })

  test("expect: quiet marks it as meant: an ok line, said so", async () => {
    const root = await withLog([{ ...RULE("quiet"), expect: "quiet" }, RULE("loud")], LOG)
    const { stdout } = await doctor(root)
    expect(historyOf(stdout)).toContain(
      "  ok       quiet — ran 3 times on 3 files since 2026-10-01, never fired, as expected (expect: quiet)",
    )
  })

  test("expect: quiet on a rule that fired: said, as info; the guard did its job", async () => {
    const root = await withLog([RULE("quiet"), { ...RULE("loud"), expect: "quiet" }], LOG)
    const { stdout } = await doctor(root)
    expect(historyOf(stdout)).toContain("  info     loud — expect: quiet, and it fired 1 time since 2026-10-01")
  })

  test("no log: no history section", async () => {
    const root = await createRepo({ ".rulecast-config.yaml": localConfig([RULE("quiet")]), "a.ts": "ok\n" })
    expect(historyOf((await doctor(root)).stdout)).toBeNull()
  })

  test("expect takes only quiet, and needs a detector", async () => {
    const bad = await createRepo({ ".rulecast-config.yaml": localConfig([{ ...RULE("a"), expect: "loud" }]) })
    expect((await doctor(bad)).stdout).toMatch(/expect/)
    const touch = await createRepo({
      ".rulecast-config.yaml": localConfig([
        { id: "t", name: "t", files: "\\.ts$", stages: ["touch"], context: ["@d.md"], expect: "quiet" },
      ]),
      "d.md": "# D\n",
    })
    expect((await doctor(touch)).stdout).toContain("expect: quiet needs detect")
  })
})

// Both leads, 0.19.0: a budget cut at an agent's stop goes only to the debug log, and looks like a
// clean pass. doctor says how often it cut, and which setting raises it.
describe("rulecast doctor: the llm file budget", () => {
  const withDebugLog = async (lines: string[], settings: Record<string, unknown> = {}) => {
    const tone = {
      id: "tone",
      name: "Tone",
      files: "\\.ts$",
      stages: ["verify"],
      detect: { llm: { model: "haiku", question: "is it rude?" } },
      message: "{{file}}:{{line}} {{reason}}",
    }
    const root = await createRepo({ ".rulecast-config.yaml": localConfig([tone], settings), "a.ts": "ok\n" })
    await stubAgentCli(root, "claude")
    const stateDir = stateDirFor(root)
    await mkdir(stateDir, { recursive: true })
    await writeFile(path.join(stateDir, "debug.log"), lines.map((each) => `${each}\n`).join(""))
    return root
  }
  const cut = (at: string, max: number, skipped: number) =>
    `${at} llm rules checked ${max} files; ${skipped} were not checked (llm.max_files_per_verify)`
  const historyOf = (stdout: string) => stdout.split("\n\n").find((block) => block.startsWith("history")) ?? null

  test("cut at stops: how often, how many files left out, and the setting to raise", async () => {
    const root = await withDebugLog([
      cut("2026-10-01T10:00:00.000Z", 10, 3),
      "2026-10-02T10:00:00.000Z something else",
      cut("2026-10-03T10:00:00.000Z", 10, 2),
    ])
    const history = historyOf((await doctor(root)).stdout)
    // From the debug log, and said so: not the findings log's (review of 4841415).
    expect(history).toMatch(/^history \(debug log since 2026-10-01\)\n/)
    expect(history).toContain(
      "  info     llm.max_files_per_verify — llm rules checked 10 files and left 5 unchecked at 2 stops since 2026-10-01; raise llm.max_files_per_verify to check them all",
    )
  })

  test("raised since: the cuts at the old setting are not said", async () => {
    const root = await withDebugLog([cut("2026-10-01T10:00:00.000Z", 10, 3)], { llm: { max_files_per_verify: 20 } })
    expect(historyOf((await doctor(root)).stdout)).toBeNull()
  })
})

// Both leads, 0.19.0: `expect: quiet` makes "matches no file" info, but only while the findings
// log shows the rule never ran on a file, and the line says what it relied on. A rule that ran on
// files before and matches none now has a pattern a rename may have left stale: still a warning.
describe("rulecast doctor: a guard rule that matches no file", () => {
  const guard = { ...RULE("guard"), files: "\\.spec\\.tsx$", expect: "quiet" }
  const dryRunLine = (stdout: string) => stdout.split("\n").find((text) => text.includes(" guard ")) ?? ""
  const withLog = async (rules: Record<string, unknown>[], records: unknown[] | null) => {
    const root = await createRepo({ ".rulecast-config.yaml": localConfig(rules), "a.ts": "ok\n" })
    if (records !== null) {
      const stateDir = stateDirFor(root)
      await mkdir(stateDir, { recursive: true })
      await writeFile(path.join(stateDir, FINDINGS_LOG), records.map((each) => `${JSON.stringify(each)}\n`).join(""))
    }
    return root
  }
  const record = (at: string, ran: Record<string, string[]>) => {
    const files = [...new Set(Object.values(ran).flat())]
    return {
      v: 1,
      at,
      s: "s1",
      a: "main",
      ev: "edit",
      files,
      ran: Object.fromEntries(Object.entries(ran).map(([rule, each]) => [rule, each.map((f) => files.indexOf(f))])),
      found: [],
      ign: [],
    }
  }

  test("never ran on a file since the log began: info, saying since when", async () => {
    const root = await withLog([guard, RULE("other")], [record("2026-10-01T10:00:00.000Z", { other: ["a.ts"] })])
    expect(dryRunLine((await doctor(root)).stdout)).toBe(
      "  info     guard — matches no file; never matched since 2026-10-01 (expect: quiet)",
    )
  })

  test("no findings log yet: info, saying there is nothing to check against", async () => {
    const root = await withLog([guard], null)
    expect(dryRunLine((await doctor(root)).stdout)).toBe(
      "  info     guard — matches no file; no findings log yet to check that it never did (expect: quiet)",
    )
  })

  test("ran on files before: a warning, whatever expect says", async () => {
    const root = await withLog([guard], [record("2026-10-01T10:00:00.000Z", { guard: ["old/a.spec.tsx"] })])
    expect(dryRunLine((await doctor(root)).stdout)).toBe(
      "  warning  guard — no file in the project matches this rule; it ran on 1 file since 2026-10-01, so its files pattern may be stale",
    )
  })

  // Review of 7925459.
  test("ran before only in the rotated log: a warning, since when from the rotated file", async () => {
    const root = await withLog([guard], [record("2026-10-05T10:00:00.000Z", {})])
    await writeFile(
      path.join(stateDirFor(root), FINDINGS_LOG_ROTATED),
      `${JSON.stringify(record("2026-09-01T10:00:00.000Z", { guard: ["old/a.spec.tsx"] }))}\n`,
    )
    expect(dryRunLine((await doctor(root)).stdout)).toBe(
      "  warning  guard — no file in the project matches this rule; it ran on 1 file since 2026-09-01, so its files pattern may be stale",
    )
  })

  test("ran before only in the weekly summary: a warning, naming the summary", async () => {
    const root = await withLog([guard], [record("2026-10-05T10:00:00.000Z", {})])
    const row = { v: 1, log: "older", to: "2026-09-30T00:00:00.000Z", week: "2026-09-21", rule: "guard" }
    await writeFile(
      path.join(stateDirFor(root), FINDINGS_WEEKLY),
      `${JSON.stringify({ ...row, runs: 4, sessions: 1, fired: 0, files: {}, first: "2026-09-22T00:00:00.000Z" })}\n`,
    )
    expect(dryRunLine((await doctor(root)).stdout)).toBe(
      "  warning  guard — no file in the project matches this rule; it ran 4 times in the weeks the weekly summary keeps, from 2026-09-21, so its files pattern may be stale",
    )
  })

  test("an aliased rule is looked up by the name it was logged under", async () => {
    const aliased = { ...guard, id: "guard-original", alias: "guard" }
    const root = await withLog([aliased], [record("2026-10-01T10:00:00.000Z", { guard: ["old/a.spec.tsx"] })])
    expect(dryRunLine((await doctor(root)).stdout)).toContain(
      "warning  guard — no file in the project matches this rule; it ran on 1 file",
    )
  })

  // AKA lead, 0.20.0: a hook rule that had no `files` ran on every changed file until `files` was
  // added (0.17's doctor hint). Files its pattern never matched are not "matched before".
  test("ran before only on files its current pattern doesn't match: never matched, so info", async () => {
    const root = await withLog([guard], [record("2026-10-01T10:00:00.000Z", { guard: ["pyproject.toml", "a.ts"] })])
    expect(dryRunLine((await doctor(root)).stdout)).toBe(
      "  info     guard — matches no file; never matched since 2026-10-01 (expect: quiet)",
    )
  })

  // Review of 9db1bcb.
  test("a summary week whose recorded files the pattern doesn't take now: those runs don't count", async () => {
    const root = await withLog([guard], [record("2026-10-05T10:00:00.000Z", {})])
    const row = { v: 1, log: "older", to: "2026-09-30T00:00:00.000Z", week: "2026-09-21", rule: "guard" }
    await writeFile(
      path.join(stateDirFor(root), FINDINGS_WEEKLY),
      `${JSON.stringify({ ...row, runs: 4, sessions: 1, fired: 1, files: { "pyproject.toml": 1 }, first: "2026-09-22T00:00:00.000Z" })}\n`,
    )
    expect(dryRunLine((await doctor(root)).stdout)).toContain("info     guard — matches no file; never matched since")
  })

  test("a record with files on both sides of the pattern counts only those it takes", async () => {
    const root = await withLog(
      [guard],
      [record("2026-10-01T10:00:00.000Z", { guard: ["old/a.spec.tsx", "pyproject.toml", "b.ts"] })],
    )
    expect(dryRunLine((await doctor(root)).stdout)).toContain("it ran on 1 file since 2026-10-01")
  })

  test("a deleted file only its content could type: it can't be checked, so it counts", async () => {
    const shell = { ...RULE("guard"), files: "^bin/", types: ["shell"], expect: "quiet" }
    const root = await withLog([shell], [record("2026-10-01T10:00:00.000Z", { guard: ["bin/deploy"] })])
    expect(dryRunLine((await doctor(root)).stdout)).toContain(
      "warning  guard — no file in the project matches this rule; it ran on 1 file",
    )
  })

  // Re-review of 36c2d46.
  test("a deleted file its path alone types (old/x.py) is told by its path: not counted", async () => {
    const shell = { ...RULE("guard"), files: "", types: ["shell"], expect: "quiet" }
    const root = await withLog([shell], [record("2026-10-01T10:00:00.000Z", { guard: ["old/x.py", "README.md"] })])
    expect(dryRunLine((await doctor(root)).stdout)).toContain("info     guard — matches no file; never matched since")
  })

  test("a deleted file the config's own exclude leaves out: not counted", async () => {
    const shell = { ...RULE("guard"), files: "", types: ["shell"], expect: "quiet" }
    const root = await createRepo({
      ".rulecast-config.yaml": localConfig([shell], { exclude: "^vendor/" }),
      "a.ts": "ok\n",
    })
    const stateDir = stateDirFor(root)
    await mkdir(stateDir, { recursive: true })
    await writeFile(
      path.join(stateDir, FINDINGS_LOG),
      `${JSON.stringify(record("2026-10-01T10:00:00.000Z", { guard: ["vendor/bin/run"] }))}\n`,
    )
    expect(dryRunLine((await doctor(root)).stdout)).toContain("info     guard — matches no file; never matched since")
  })

  test("without expect: quiet, the warning as before", async () => {
    const root = await withLog([{ ...guard, expect: undefined }], null)
    expect(dryRunLine((await doctor(root)).stdout)).toBe("  warning  guard — no file in the project matches this rule")
  })
})
