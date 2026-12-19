import { execFileSync } from "node:child_process"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { gitHookCommand } from "../src/core/binary-home"

/**
 * `VERSION` is a literal because it has to survive bundling into dist/ and into a
 * `bun build --compile` binary, so it cannot read package.json at run time. changesets writes only
 * package.json, so the `version` script it runs calls this afterwards. test/core/version.test.ts
 * is what fails if the two ever come apart.
 */
const VERSION_LINE = /^export const VERSION = "[^"]*"$/m

const require = createRequire(import.meta.url)
const packageDir = fileURLToPath(new URL("../", import.meta.url))
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url))

/** The contents version.ts should have for `version`. Throws when its VERSION line is not there. */
export function withVersion(source: string, version: string): string {
  const matches = source.match(new RegExp(VERSION_LINE.source, "gm")) ?? []
  if (matches.length !== 1) {
    throw new Error(`expected exactly one \`export const VERSION = "…"\` line, found ${matches.length}`)
  }
  return source.replace(VERSION_LINE, `export const VERSION = "${version}"`)
}

async function packageVersion(): Promise<string> {
  const { version } = JSON.parse(await readFile(path.join(packageDir, "package.json"), "utf8"))
  return version
}

export async function generateVersionFile(): Promise<{ target: string; source: string }> {
  const target = path.join(packageDir, "src/core/version.ts")
  return { target, source: withVersion(await readFile(target, "utf8"), await packageVersion()) }
}

/** The Claude Code plugin's manifest: its `version` is how the marketplace tells users there is an update. */
export async function generatePluginManifest(): Promise<{ target: string; source: string }> {
  const target = path.join(repoRoot, "plugins/rulecast/.claude-plugin/plugin.json")
  const manifest = JSON.parse(await readFile(target, "utf8")) as Record<string, unknown>
  return { target, source: `${JSON.stringify({ ...manifest, version: await packageVersion() }, null, 2)}\n` }
}

/**
 * Links from the plugin's skills to agents/ docs are pinned to a tag, as every link to them is: the
 * docs on main may describe a CLI the user does not have yet. The tag is this version's.
 */
const PINNED_DOC = /(https:\/\/raw\.githubusercontent\.com\/syv-ai\/rulecast\/)v\d+\.\d+\.\d+(\/agents\/)/g

export function withPinnedDocs(source: string, version: string): string {
  return source.replace(PINNED_DOC, `$1v${version}$2`)
}

export async function generateSkillFiles(): Promise<{ target: string; source: string }[]> {
  const skills = path.join(repoRoot, "plugins/rulecast/skills")
  const version = await packageVersion()
  const entries = await readdir(skills, { recursive: true })
  const targets = entries.filter((entry) => entry.endsWith(".md")).map((entry) => path.join(skills, entry))
  return Promise.all(
    targets.sort().map(async (target) => ({ target, source: withPinnedDocs(await readFile(target, "utf8"), version) })),
  )
}

/** The plugin's skills that also ship as native Codex and Pi workflow skills, `rulecast-<name>`. */
const WORKFLOW_SKILLS = ["setup", "add-rule", "review"] as const
const WORKFLOW_SKILL = WORKFLOW_SKILLS.join("|")

export function nativeWorkflowSkill(source: string, name: string, harness: "codex" | "pi" = "codex"): string {
  const providerNote = [
    "## Codex judging provider",
    "",
    "The Codex judging provider is unavailable. This overrides any setup guide advice",
    "to select the current harness as judge. Do not pass unsupported --llm-provider",
    "flags or invent authentication. Omit LLM configuration unless the user explicitly",
    "approves a supported alternate existing provider: claude-code, opencode, anthropic",
    "or openai-compatible. Use only its already-configured authentication.",
    "Keep deterministic rules available without LLM configuration and preserve the",
    "preview-and-approval workflow: nothing is written until the user approves.",
    "",
  ].join("\n")
  const pinned = source
    .replace(new RegExp(`^name: (${WORKFLOW_SKILL})$`, "m"), `name: rulecast-${name}`)
    .replace(new RegExp(`/rulecast:(${WORKFLOW_SKILL})`, "g"), (_, skill: string) => `$rulecast-${skill}`)
    .replace(/^argument-hint:.*\n/gm, "")
    .replace(
      /The developer asked to set rulecast up\. They said: \$ARGUMENTS/,
      "The developer asked to set rulecast up. Use any request supplied after $rulecast-setup as their setup preferences.",
    )
    .replace(
      /The developer asked for: \$ARGUMENTS/,
      "Use the convention supplied after $rulecast-add-rule in the developer's message. With no convention supplied, use what this session showed, as described below.",
    )
    .replace(
      /The developer asked for a review\. Directories they named: \$ARGUMENTS/,
      "The developer asked for a review. Use any directories supplied after $rulecast-review in the developer's message.",
    )
  const piProviderNote = [
    "## Pi judging provider",
    "",
    "Only enable --llm-provider pi after developer approval. Choose an exact native",
    "provider/model identifier for --llm-model; Claude aliases such as haiku are not",
    "mapped to Pi models. Reuse native Pi authentication without reading credentials.",
    "The judge requires the public Pi CLI >=1.10.0 and Node >=22.19.0. If pi is a",
    "custom launcher, configure RULECAST_PI_CLI to the installed package public entry",
    "dist/bundle/cli.js rather than loading launcher extensions. Extension-only",
    "providers are unavailable with discovery disabled. If judging is unavailable,",
    "keep deterministic rules and explain the limitation; never invent credentials",
    "or silently substitute a provider. Nothing is written before developer approval.",
    "",
  ].join("\n")
  const annotated = pinned.replace(
    /^(---\r?\n[\s\S]*?\r?\n---\r?\n)/,
    `$1\n${harness === "codex" ? providerNote : piProviderNote}\n`,
  )
  const correction = /^when_to_use: '(.*)'\n/m.exec(annotated)
  if (correction === null) return annotated
  return annotated
    .replace(correction[0], "")
    .replace(
      /^description: (.*)$/m,
      (_, description: string) => `description: ${JSON.stringify(`${description} ${correction[1]}`)}`,
    )
}

export function piWorkflowSkill(source: string, name: string): string {
  return nativeWorkflowSkill(source, name, "pi").replace(
    new RegExp(`\\$rulecast-(${WORKFLOW_SKILL})`, "g"),
    "/skill:rulecast-$1",
  )
}

export async function generateWorkflowAssets(): Promise<{ target: string; source: string }[]> {
  const version = await packageVersion()
  const skills = await Promise.all(
    WORKFLOW_SKILLS.map(async (name) => {
      const source = await readFile(path.join(repoRoot, `plugins/rulecast/skills/${name}/SKILL.md`), "utf8")
      return {
        file: `.agents/skills/rulecast-${name}/SKILL.md`,
        content: nativeWorkflowSkill(withPinnedDocs(source, version), name),
      }
    }),
  )
  const embedded = `export const CODEX_WORKFLOW_FILES = [\n${skills.map(({ file, content }) => `  {\n    file: ${JSON.stringify(file)},\n    content:\n      ${JSON.stringify(content)},\n    protected: true,\n  },`).join("\n")}\n]\n`
  const piSkills = await Promise.all(
    WORKFLOW_SKILLS.map(async (name) => ({
      file: `.pi/skills/rulecast-${name}/SKILL.md`,
      content: piWorkflowSkill(
        withPinnedDocs(
          await readFile(path.join(repoRoot, `plugins/rulecast/skills/${name}/SKILL.md`), "utf8"),
          version,
        ),
        name,
      ),
    })),
  )
  const piEmbedded = `export const PI_WORKFLOW_FILES = [\n${piSkills.map(({ file, content }) => `  {\n    file: ${JSON.stringify(file)},\n    content:\n      ${JSON.stringify(content)},\n    protected: true,\n  },`).join("\n")}\n]\n`
  return [
    ...piSkills.map(({ file, content }) => ({ target: path.join(repoRoot, file), source: content })),
    { target: path.join(packageDir, "src/core/pi-workflow-assets.ts"), source: piEmbedded },
    ...skills.map(({ file, content }) => ({ target: path.join(repoRoot, file), source: content })),
    { target: path.join(packageDir, "src/core/workflow-assets.ts"), source: embedded },
  ].map((asset) =>
    asset.target.endsWith(".ts")
      ? {
          ...asset,
          source: execFileSync(
            process.execPath,
            [require.resolve("@biomejs/biome/bin/biome"), "format", "--stdin-file-path", asset.target],
            { cwd: repoRoot, input: asset.source, encoding: "utf8" },
          ),
        }
      : asset,
  )
}

const PRE_COMMIT_REV = /(- repo: https:\/\/github\.com\/syv-ai\/rulecast-pre-commit\n\s+rev: )v\d+\.\d+\.\d+/g
const RULECAST_REPO_REV = /(- repo: https:\/\/github\.com\/syv-ai\/rulecast\n\s+rev: )v\d+\.\d+\.\d+/g
const README_STATUS = /^\d+\.\d+\.( Before 1\.0 )/gm

/** Throws unless `pattern` matches `source` exactly once, rather than go stale quietly. */
function once(source: string, pattern: RegExp, file: string, name: string): void {
  if ((source.match(pattern) ?? []).length !== 1) throw new Error(`${file}: expected one match for ${name}`)
}

/** The README's Status names the minor version: it said 0.4 at 0.7.0. */
export function withReadmeVersion(source: string, version: string): string {
  const [major, minor] = version.split(".")
  once(source, README_STATUS, "README.md", "the Status line")
  return source.replace(README_STATUS, `${major}.${minor}.$1`)
}

/** The Git hooks guide's pre-commit snippet pins this repository by tag: it said v0.4.0 at 0.7.0. */
export function withPreCommitRev(source: string, version: string): string {
  once(source, PRE_COMMIT_REV, GIT_HOOKS_GUIDE, "the pre-commit snippet's rev")
  return source.replace(PRE_COMMIT_REV, `$1v${version}`)
}

/** A `repo:` entry for this repository and the `rev:` under it, pinned to this version's tag. */
export function withRepoRev(source: string, version: string, file: string, name = "the rulecast repo's rev"): string {
  once(source, RULECAST_REPO_REV, file, name)
  return source.replace(RULECAST_REPO_REV, `$1v${version}`)
}

/** The rule format's example config pins the catalog by tag: it said v0.2.0 at 0.12.0. */
export const RULE_FORMAT = "agents/reference/rule-format.md"

export async function generateRuleFormat(): Promise<{ target: string; source: string }> {
  const target = path.join(repoRoot, RULE_FORMAT)
  return { target, source: withRepoRev(await readFile(target, "utf8"), await packageVersion(), RULE_FORMAT) }
}

/** DRAFT-RULES.md's catalog-override example keeps init's entry, rev and all: it said v0.3.0 at 0.12.0. */
export const DRAFT_RULES = "agents/DRAFT-RULES.md"

export async function generateDraftRules(): Promise<{ target: string; source: string }> {
  const target = path.join(repoRoot, DRAFT_RULES)
  return { target, source: withRepoRev(await readFile(target, "utf8"), await packageVersion(), DRAFT_RULES) }
}

/** The git-hook commands' arguments, by where they appear. */
/** Every one is --quiet: a commit or push that passes says nothing, and findings are said in full. */
export const GIT_HOOK_ARGS = {
  preCommit: "run --quiet",
  prePush: 'run --quiet --from-ref "$PRE_COMMIT_FROM_REF" --to-ref "$PRE_COMMIT_TO_REF"',
  lefthookPush: 'run --quiet --from-ref "$(git merge-base origin/HEAD HEAD)" --to-ref HEAD',
  /**
   * The commit-msg hook reads the message file as the script's $1 (#79). pre-commit appends it after
   * the `--` itself; lefthook and hk get COMMIT_MSG_FILE there.
   */
  commitMsg: 'run --quiet --commit-msg "$1"',
} as const

/**
 * Where lefthook and hk put the commit message file: after gitHookCommand's `--`, outside its
 * single-quoted script. In a linked worktree the file is an absolute path, which can hold a space.
 * hk puts it in as it is, and so did lefthook before 2.2.4: hence the quotes. lefthook 2.3.3 drops
 * them and shell-escapes the path with single quotes, which only works outside the script.
 * lefthook 2.2.4 to 2.3.2 drop them without escaping and split such a path (lefthook #1613).
 */
export const COMMIT_MSG_FILE = { lefthook: '"{1}"', hk: '"{{commit_msg_file}}"' } as const

/** The commit-msg command for a hook manager that puts the message file in place of `file`. */
export function commitMsgCommand(file: string): string {
  return `${gitHookCommand(GIT_HOOK_ARGS.commitMsg)} ${file}`
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/**
 * Rewrites each `<prefix>sh -c '…' --[ args]<suffix>` line in `source` with the next of `commands`.
 * Throws on a count mismatch.
 */
function withCommandLines(source: string, prefix: string, commands: string[], what: string, suffix = ""): string {
  const pattern = new RegExp(`^(${escaped(prefix)})sh -c '.*' --( .*)?${escaped(suffix)}$`, "gm")
  const found = (source.match(pattern) ?? []).length
  if (found !== commands.length)
    throw new Error(`${what}: expected ${commands.length} git-hook commands, found ${found}`)
  let next = 0
  return source.replace(pattern, (_, start: string) => `${start}${commands[next++]}${suffix}`)
}

/** The Git hooks guide's hk snippet: the same commands, in Pkl raw strings, which need no escaping. */
export function withHkCommands(source: string): string {
  return withCommandLines(
    source,
    '        check = #"',
    [
      gitHookCommand(GIT_HOOK_ARGS.preCommit),
      gitHookCommand(GIT_HOOK_ARGS.lefthookPush),
      commitMsgCommand(COMMIT_MSG_FILE.hk),
    ],
    GIT_HOOKS_GUIDE,
    '"#',
  )
}

/** The Git hooks guide's lefthook snippet runs gitHookCommand, the order the agent hooks use. */
export function withLefthookCommands(source: string): string {
  return withCommandLines(
    source,
    "      run: ",
    [
      gitHookCommand(GIT_HOOK_ARGS.preCommit),
      gitHookCommand(GIT_HOOK_ARGS.lefthookPush),
      commitMsgCommand(COMMIT_MSG_FILE.lefthook),
    ],
    GIT_HOOKS_GUIDE,
  )
}

/** .pre-commit-hooks.yaml's three entries are gitHookCommand. */
export async function generatePreCommitHooks(): Promise<{ target: string; source: string }> {
  const target = path.join(repoRoot, ".pre-commit-hooks.yaml")
  const commands = [
    gitHookCommand(GIT_HOOK_ARGS.preCommit),
    gitHookCommand(GIT_HOOK_ARGS.prePush),
    gitHookCommand(GIT_HOOK_ARGS.commitMsg),
  ]
  return {
    target,
    source: withCommandLines(await readFile(target, "utf8"), "  entry: ", commands, ".pre-commit-hooks.yaml"),
  }
}

/** The root README; `pnpm readme` mirrors it into the package afterwards. */
export async function generateReadme(): Promise<{ target: string; source: string }> {
  const target = path.join(repoRoot, "README.md")
  return { target, source: withReadmeVersion(await readFile(target, "utf8"), await packageVersion()) }
}

const INSTALL_SCRIPT_VERSION = /^VERSION="\d+\.\d+\.\d+"$/gm

/** install.sh downloads the release it names in its one `VERSION="x.y.z"` line. */
export function withInstallScriptVersion(source: string, version: string): string {
  once(source, INSTALL_SCRIPT_VERSION, "install.sh", 'the VERSION="…" line')
  return source.replace(INSTALL_SCRIPT_VERSION, `VERSION="${version}"`)
}

export async function generateInstallScript(): Promise<{ target: string; source: string }> {
  const target = path.join(repoRoot, "install.sh")
  return { target, source: withInstallScriptVersion(await readFile(target, "utf8"), await packageVersion()) }
}

/** The guide with the pre-commit and lefthook snippets. */
export const GIT_HOOKS_GUIDE = "guides/git-hooks-ci.md"

export async function generateGitHooksGuide(): Promise<{ target: string; source: string }> {
  const target = path.join(repoRoot, GIT_HOOKS_GUIDE)
  const source = withPreCommitRev(await readFile(target, "utf8"), await packageVersion())
  return { target, source: withHkCommands(withLefthookCommands(source)) }
}

/** The setup page as artifact publishers take it: a fragment they wrap in their own document (#81). */
export const SETUP_PAGE = "agents/setup-page.html"
/** The same page as a whole document, for an agent that shows it as a local file. */
export const SETUP_PAGE_LOCAL = "agents/setup-page.local.html"

/** A page fragment as a document: its title, links and style in a head, the rest in a body. */
export function setupPageDocument(fragment: string): string {
  const main = fragment.indexOf("<main")
  const title = fragment.indexOf("<title>")
  if (main === -1 || title === -1) throw new Error("a page fragment needs a <title> and a <main>")
  const comment = fragment.slice(0, title).trimEnd()
  return [
    "<!DOCTYPE html>",
    `<!-- Generated from ${SETUP_PAGE} by pnpm sync-version: edit that file. -->`,
    comment,
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    fragment.slice(title, main).trimEnd(),
    "</head>",
    "<body>",
    fragment.slice(main).trimEnd(),
    "</body>",
    "</html>",
    "",
  ].join("\n")
}

export async function generateSetupPageLocal(): Promise<{ target: string; source: string }> {
  const fragment = await readFile(path.join(repoRoot, SETUP_PAGE), "utf8")
  return { target: path.join(repoRoot, SETUP_PAGE_LOCAL), source: setupPageDocument(fragment) }
}

/** The conventions review page (#82): a fragment, and the same page as a whole document. */
export const CONVENTIONS_REVIEW = "agents/conventions-review.html"
export const CONVENTIONS_REVIEW_LOCAL = "agents/conventions-review.local.html"

export async function generateConventionsReviewLocal(): Promise<{ target: string; source: string }> {
  const fragment = await readFile(path.join(repoRoot, CONVENTIONS_REVIEW), "utf8")
  const document = setupPageDocument(fragment).replace(
    `Generated from ${SETUP_PAGE} by`,
    `Generated from ${CONVENTIONS_REVIEW} by`,
  )
  return { target: path.join(repoRoot, CONVENTIONS_REVIEW_LOCAL), source: document }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = [
    await generateVersionFile(),
    await generatePluginManifest(),
    ...(await generateSkillFiles()),
    ...(await generateWorkflowAssets()),
    await generateReadme(),
    await generateGitHooksGuide(),
    await generateRuleFormat(),
    await generateDraftRules(),
    await generateInstallScript(),
    await generatePreCommitHooks(),
    await generateSetupPageLocal(),
    await generateConventionsReviewLocal(),
  ]
  if (process.argv.includes("--check")) {
    for (const { target, source } of files) {
      if ((await readFile(target, "utf8").catch(() => null)) !== source) {
        process.stderr.write(`${path.relative(repoRoot, target)} is stale: run pnpm sync-version\n`)
        process.exitCode = 1
      }
    }
  } else {
    for (const { target, source } of files) {
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, source)
    }
    process.stdout.write(`wrote ${files.map(({ target }) => path.relative(repoRoot, target)).join(", ")}\n`)
  }
}
