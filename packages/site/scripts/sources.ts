import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { parse } from "yaml"
import { commandsMarkdown, HELP_DIR } from "./commands"

/**
 * Every read of the repository's own Markdown goes through here. The site has no copy of the docs:
 * its pages are cut from README.md and agents/ at build time, so a page cannot say something its
 * source does not.
 */
export const REPO_ROOT = repoRoot()

/**
 * The workspace root, found from the working directory rather than this file's URL: Astro bundles
 * this module into dist/ before running it, so `import.meta.url` is not where this file lives.
 */
function repoRoot(): string {
  for (let dir = process.cwd(); ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, "pnpm-workspace.yaml"))) return dir
    if (path.dirname(dir) === dir) throw new Error(`no pnpm-workspace.yaml above ${process.cwd()}`)
  }
}

export type PageSource =
  /** README sections, in this order, by their `##` heading. `LEAD` is the text above the first one. */
  | { readme: string[]; file?: string }
  /** One file under agents/ or guides/, whole. */
  | { file: string }
  /** A hand-written page in src/content/docs/<route>.mdx. */
  | { hand: true }
  /** The CLI's help, recorded in HELP_DIR (scripts/commands.ts). */
  | { help: true }

export interface Page {
  route: string
  title: string
  description: string
  group: string
  source: PageSource
  /** Shown above the source's text: what the site says about a page that was not written for it. */
  intro?: string
}

export const LEAD = "(lead)"

/**
 * The environment variable that tells the build which ref scripts/content-from.ts checked the
 * site's content out from. Only the release build sets it (.github/workflows/pages.yml). Without it
 * the content is the working tree's own: main's, in development and in tests. It is not a file, so
 * nothing left behind by one run can pin another's links to an old tag.
 */
export const CONTENT_REF_ENV = "SITE_CONTENT_REF"

/** The ref the site's content is from: a release tag, "main", or null for the working tree's own. */
export function contentRef(): string | null {
  return process.env[CONTENT_REF_ENV]?.trim() || null
}

/** Whether the content is a release's, which may be older than the site's code. */
export const fromRelease = (ref = contentRef()) => ref !== null && /^v\d/.test(ref)

/** A repository file on GitHub, at the ref the site's content is from. */
export const BLOB = `https://github.com/syv-ai/rulecast/blob/${contentRef() ?? "main"}/`

/** Where the site is served: https://syv-ai.github.io/rulecast/. */
export const SITE = "https://syv-ai.github.io"
export const BASE = "/rulecast"
export const SITE_URL = `${SITE}${BASE}/`

/** The note on a page written for agents: they read it raw, at the released tag. */
function forAgents(file: string): string {
  return `:::note[Written for coding agents]\nThis page is the file your agent reads. Give it the raw file, from the latest release: <${agentDocUrl(file)}>\n:::`
}

/** The installer, served at the site's root as `/install.sh`: the latest release's. */
export const INSTALL_SCRIPT = "install.sh"

/**
 * Everything the site is built from, as repository paths. The site's own code is always main's;
 * these come from the latest release tag (scripts/content-from.ts), so the site documents what
 * `npx @syv-ai/rulecast` installs, not what main has not released yet.
 */
export const CONTENT_PATHS = [
  "README.md",
  "agents",
  "guides",
  INSTALL_SCRIPT,
  "packages/rulecast/package.json",
  "packages/rulecast/test/goldens/delivery",
  HELP_DIR,
]

/**
 * The agent docs are also served raw, at their repository paths under the site, so their relative
 * links still resolve. Built from the latest release, these URLs always mean "the version npx
 * installs", with no tag to bump.
 */
export const AGENT_DOCS_DIR = "agents"
export function agentDocUrl(file: string): string {
  return `${SITE_URL}${file}`
}

/**
 * Pages that moved: an old link lands on the page its content went to. A target names a page and
 * no anchor: a redeploy of an older tag builds that tag's content, whose headings may not be main's
 * (v0.12.0's guides/agents.md has no Claude Code section). Claude Code is the first section of
 * guides/agents.md anyway.
 */
export const REDIRECTS: Record<string, string> = {
  "/guides/claude-code-plugin/": `${BASE}/guides/agents/`,
}

/** Sidebar groups, in order. */
export const GROUPS = ["Start here", "Guides", "Advanced", "Reference", "For agents"] as const

/** Groups the sidebar shows closed until opened: the agent docs are for agents, read raw. */
export const COLLAPSED: readonly (typeof GROUPS)[number][] = ["For agents"]

/**
 * The Starlight sidebar: GROUPS in order, each with its PAGES in order, COLLAPSED ones closed.
 * astro.config.ts passes it to Starlight as `sidebar`.
 */
export function sidebar() {
  return GROUPS.map((label) => ({
    label,
    collapsed: COLLAPSED.includes(label),
    items: PAGES.filter((page) => page.group === label).map((page) => ({ label: page.title, link: `/${page.route}/` })),
  }))
}

/**
 * Which source becomes which page, as main has them. The site's code is main's and its content may
 * be an older release's (scripts/content-from.ts), which may not have every source yet: PAGES is
 * this table less what that release lacks.
 */
export const PAGE_TABLE: Page[] = [
  {
    route: "getting-started",
    title: "Getting started",
    description: "Install rulecast and set it up with one command.",
    group: "Start here",
    source: { readme: ["Getting started", "Install"] },
  },
  {
    route: "how-it-works",
    title: "How it works",
    description: "Where rulecast sits between your agent and its tools, and what it costs.",
    group: "Start here",
    source: { hand: true },
  },
  {
    route: "guides/writing-rules",
    title: "Writing rules",
    description: "A rule pairs a check with a message and the doc section it enforces.",
    group: "Guides",
    source: { readme: ["A rule"], file: "guides/writing-rules.md" },
  },
  {
    route: "guides/adopting-rules",
    title: "Adopting rules",
    description: "Adopt a rule on a codebase that already breaks it.",
    group: "Guides",
    source: { file: "guides/adopting-rules.md" },
  },
  {
    route: "guides/git-hooks-ci",
    title: "Git hooks and CI",
    description: "The same rules in pre-commit, pre-push and CI.",
    group: "Guides",
    source: { file: "guides/git-hooks-ci.md" },
  },
  {
    route: "guides/harness-loop",
    title: "The harness loop",
    description: "Reviews that turn findings and corrections into rule changes you decide.",
    group: "Guides",
    source: { file: "guides/harness-loop.md" },
  },
  {
    route: "guides/agents",
    title: "Using it with your agent",
    description: "Native Claude Code, Pi and Codex integrations, setup, and capability differences.",
    group: "Guides",
    source: { file: "guides/agents.md" },
  },
  {
    route: "guides/agent-loops",
    title: "Agent loops",
    description: "rulecast as the check in /goal, /loop, scheduled and headless agent runs.",
    group: "Advanced",
    source: { file: "agents/reference/loops.md" },
  },
  {
    route: "guides/advanced",
    title: "Several agents and git",
    description: "Subagents, parallel agents in one working tree, and git operations during a turn.",
    group: "Advanced",
    source: { file: "guides/advanced.md" },
  },
  {
    route: "reference/commands",
    title: "Commands",
    description: "Every rulecast command and its flags, as the CLI's help prints them.",
    group: "Reference",
    source: { help: true },
    intro:
      "`rulecast help --all` and each command's `--help`, as this release prints them. The exit codes, and the JSON and SARIF a script can rely on, are in the [output contract](agents/reference/output.md#exit-codes).",
  },
  {
    route: "reference/rule-format",
    title: "Rule format",
    description: "Every key of .rulecast-config.yaml.",
    group: "Reference",
    source: { file: "agents/reference/rule-format.md" },
  },
  {
    route: "reference/detectors",
    title: "Detectors",
    description: "Each detector, its config and its template variables.",
    group: "Reference",
    source: { readme: ["Detectors"], file: "agents/reference/detectors.md" },
  },
  {
    route: "reference/tool-recipes",
    title: "Tool recipes",
    description:
      "A tested rule for each tool a project already runs: type checkers, dead-code finders, security scanners, hooks.",
    group: "Reference",
    source: { file: "agents/reference/tool-recipes.md" },
  },
  {
    route: "reference/output",
    title: "Output contract",
    description: "Exit codes, the JSON and SARIF output, and how finding ids are computed.",
    group: "Reference",
    source: { file: "agents/reference/output.md" },
  },
  {
    route: "reference/stats",
    title: "Stats and replay",
    description: "What rulecast stats and rulecast replay print: the agent's findings over past sessions.",
    group: "Reference",
    source: { file: "agents/reference/stats.md" },
  },
  {
    route: "agents/setup",
    title: "SETUP.md",
    description: "The instructions an agent follows to set rulecast up.",
    group: "For agents",
    source: { file: "agents/SETUP.md" },
    intro: forAgents("agents/SETUP.md"),
  },
  {
    route: "agents/conventions",
    title: "CONVENTIONS.md",
    description: "The instructions an agent follows to work out your conventions with you.",
    group: "For agents",
    source: { file: "agents/CONVENTIONS.md" },
    intro: forAgents("agents/CONVENTIONS.md"),
  },
  {
    route: "agents/draft-rules",
    title: "DRAFT-RULES.md",
    description: "The instructions an agent follows to draft rules from your docs.",
    group: "For agents",
    source: { file: "agents/DRAFT-RULES.md" },
    intro: forAgents("agents/DRAFT-RULES.md"),
  },
]

/**
 * The pages whose source is there to build from. On main every source must be there: a page whose
 * file is missing is a mistake, and throws. A release from before a page's source existed has no
 * such page: one made only of that file is left off the site, and one that also has README
 * sections keeps them and drops the file.
 */
export function availablePages(table: Page[], exists: (file: string) => boolean, released: boolean): Page[] {
  const pages: Page[] = []
  for (const page of table) {
    const file = "file" in page.source ? page.source.file : undefined
    if (file === undefined || exists(file)) pages.push(page)
    else if (!released) throw new Error(`page ${page.route}: its source ${file} does not exist`)
    else if ("readme" in page.source) pages.push({ ...page, source: { readme: page.source.readme } })
  }
  return pages
}

/** The sidebar, the sync and the link rewriting all read this list. */
export const PAGES: Page[] = availablePages(PAGE_TABLE, (file) => existsSync(path.join(REPO_ROOT, file)), fromRelease())

/**
 * README sections that are not a page of their own. Performance is imported by how-it-works.mdx.
 * The lead is the landing page's job, and its output block is read by openingOutput(); the license
 * is linked from the footer, "Learn more" is the sidebar's job, the Commands page is built from the
 * CLI's help rather than from the README's short table, and Status is for GitHub and npm readers.
 */
export const FRAGMENTS: Record<string, string> = { performance: "Performance" }
/** The page that imports FRAGMENTS, so the page a link to one of their headings goes to. */
export const FRAGMENT_PAGE = "how-it-works"
export const DROPPED = [LEAD, "Commands", "Learn more", "License", "Status"]

const FENCE = /^(```|~~~)/

/**
 * The README's lead and its `##` sections by heading. A `##` inside a fenced block is not a heading.
 * What the README centers in a `<div align="center">` (its header of logo, title, badges and links,
 * and the demo) is GitHub's and npm's: the site has its own, so it is dropped. A `<details>` is
 * unwrapped, so what it hides on GitHub shows on the site.
 */
export function readmeSections(markdown: string): Map<string, string> {
  const sections = new Map<string, string>()
  let heading = LEAD
  let lines: string[] = []
  let fenced = false
  let header = false
  // The README's pointer to the site (a link to its home page) is no part of the site.
  const flush = () =>
    sections.set(
      heading,
      lines
        .join("\n")
        .split(/\n\n+/)
        .filter((paragraph) => !paragraph.includes(`](${SITE_URL})`))
        .join("\n\n")
        .trim(),
    )
  for (const line of markdown.split("\n")) {
    if (header) {
      if (line.trim() === "</div>") header = false
      continue
    }
    if (!fenced && line.trim() === '<div align="center">') {
      header = true
      continue
    }
    if (!fenced && /^<\/?details>$|^<summary>.*<\/summary>$/.test(line.trim())) continue
    if (FENCE.test(line)) fenced = !fenced
    const match = fenced ? null : /^## (.+)$/.exec(line)
    if (match) {
      flush()
      heading = match[1]!.trim()
      lines = []
    } else if (heading === LEAD && /^# /.test(line) && lines.length === 0) {
      // The README's own `# rulecast` title: the site has its own.
    } else {
      lines.push(line)
    }
  }
  flush()
  return sections
}

/** A Markdown file's `# ` title and the rest of it. */
export function splitTitle(markdown: string): { title: string | null; body: string } {
  const match = /^# (.+)\n/.exec(markdown)
  return match
    ? { title: match[1]!.trim(), body: markdown.slice(match[0].length).trim() }
    : { title: null, body: markdown }
}

export function readSource(relative: string): string {
  return readFileSync(path.join(REPO_ROOT, relative), "utf8")
}

export function readme(): Map<string, string> {
  return readmeSections(readSource("README.md"))
}

/**
 * Throws naming every README section that no page, fragment or drop places, and every placed
 * section the README no longer has. A new README section fails the build until someone decides
 * where it goes.
 */
export function assertPlaced(sections: Map<string, string>): void {
  const placed = [
    ...PAGES.flatMap((page) => ("readme" in page.source ? page.source.readme : [])),
    ...Object.values(FRAGMENTS),
    ...DROPPED,
  ]
  const unplaced = [...sections.keys()].filter((heading) => !placed.includes(heading))
  const missing = placed.filter((heading) => !sections.has(heading))
  const problems = [
    ...unplaced.map(
      (heading) => `README section "${heading}" is on no page: place it in packages/site/scripts/sources.ts`,
    ),
    ...missing.map(
      (heading) =>
        `packages/site/scripts/sources.ts places README section "${heading}", which the README no longer has`,
    ),
  ]
  if (problems.length > 0) throw new Error(problems.join("\n"))
}

/** A piece of a page and the repository file its relative links resolve against. */
export interface PagePart {
  markdown: string
  source: string
}

/**
 * A page's Markdown, in parts, before link rewriting. A README section's heading is dropped when it
 * is the page's title, which Starlight already prints.
 */
export function pageParts(page: Page, sections: Map<string, string>, help = helpRecorded()): PagePart[] {
  const parts: PagePart[] = page.intro ? [{ markdown: page.intro, source: "README.md" }] : []
  if ("readme" in page.source) {
    for (const heading of page.source.readme) {
      const text = sections.get(heading) ?? ""
      const markdown = heading === page.title || heading === LEAD ? text : `## ${heading}\n\n${text}`
      parts.push({ markdown, source: "README.md" })
    }
  }
  if ("help" in page.source) {
    if (help) {
      parts.push({ markdown: commandsMarkdown(readSource), source: "README.md" })
    } else {
      // A release from before the help was recorded: its README's table, said to be just that.
      parts.splice(0, parts.length, { markdown: NO_HELP_NOTE, source: "README.md" })
      parts.push({ markdown: sections.get("Commands") ?? "", source: "README.md" })
    }
  }
  if ("file" in page.source && page.source.file) {
    const body = splitTitle(readSource(page.source.file)).body.replace(RELATIVE_LINKS_NOTE, "")
    parts.push({ markdown: body, source: page.source.file })
  }
  return parts
}

/** Whether the content has the CLI's help recorded, which the Commands page is built from. */
export const helpRecorded = () => existsSync(path.join(REPO_ROOT, HELP_DIR, "all.txt"))

/** The Commands page's note when the release it documents recorded no help to build it from. */
export const NO_HELP_NOTE =
  ":::note\nThis release's help was not recorded for the site, so this page is the command table from its README. `rulecast help --all` and each command's `--help` list every command and flag.\n:::"

/** A page's description: the Commands page's says what it was built from. */
export function pageDescription(page: Page, help = helpRecorded()): string {
  if ("help" in page.source && !help) {
    return "The rulecast commands, as this release's README lists them."
  }
  return page.description
}

/**
 * An agent doc's note that its relative links resolve against its own URL: true of the raw file an
 * agent reads, noise on the site, where every link is rewritten to a page.
 */
const RELATIVE_LINKS_NOTE = /^Relative links in this file resolve against this file's own URL\.\n+/m

export function pageBody(page: Page, sections: Map<string, string>): string {
  return pageParts(page, sections)
    .map((part) => part.markdown)
    .join("\n\n")
}

function firstFence(markdown: string, info: string): string {
  const match = new RegExp(`^\`\`\`${info}\\n([\\s\\S]*?)\\n\`\`\``, "m").exec(markdown)
  if (!match) throw new Error(`no \`\`\`${info} block found`)
  return match[1]!
}

/** The README's example rule: the YAML block of its "A rule" section. */
export function exampleRule(sections = readme()): string {
  return firstFence(sections.get("A rule") ?? "", "yaml")
}

/** The prompt the README gives a developer to paste into their agent, so it sets rulecast up. */
export function agentPrompt(sections = readme()): string {
  const blocks = [...(sections.get("Getting started") ?? "").matchAll(/^```text\n([\s\S]*?)\n```/gm)]
  const prompt = blocks.map((match) => match[1]!).find((block) => block.includes("SETUP.md"))
  if (prompt === undefined) throw new Error("README.md: Getting started has no prompt that names SETUP.md")
  return prompt
}

/** The README's opening output, which it says is real output. */
export function openingOutput(sections = readme()): string {
  return firstFence(sections.get(LEAD) ?? "", "")
}

/** The doc section the README's opening output delivers: where it comes from, and its text. */
export function exampleSection(sections = readme()): { ref: string; file: string; text: string } {
  const lines = openingOutput(sections).split("\n")
  const at = lines.findIndex((line) => /^-{3} .* -{3}$/.test(line))
  if (at === -1) throw new Error("README.md: the opening output delivers no doc section")
  const ref = lines[at]!.replace(/^-{3} | -{3}$/g, "")
  return {
    ref,
    file: ref.split("#")[0]!,
    text: lines
      .slice(at + 1)
      .join("\n")
      .trim(),
  }
}

export interface ExampleBinding {
  /** The rule's message template. */
  template: string
  /** The output line the template produced, without its indentation. */
  line: string
  /** Each template variable and the value it took in that line. */
  values: Record<string, string>
}

/**
 * The README's example rule must produce the README's opening output: the site draws an arrow from
 * one to the other. Throws when the rule's message template matches no line of the output.
 */
export function exampleBinding(sections = readme()): ExampleBinding {
  const rule = (parse(exampleRule(sections)) as { repos: { rules: { message: string }[] }[] }).repos[0]!.rules[0]!
  const template = rule.message
  const names: string[] = []
  const pattern = template
    .split(/(\{\{\w+\}\})/)
    .map((part) => {
      const variable = /^\{\{(\w+)\}\}$/.exec(part)
      if (!variable) return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      names.push(variable[1]!)
      return "(.+?)"
    })
    .join("")
  for (const raw of openingOutput(sections).split("\n")) {
    const line = raw.trim()
    const match = new RegExp(`^${pattern}$`).exec(line)
    if (match) return { template, line, values: Object.fromEntries(names.map((name, i) => [name, match[i + 1]!])) }
  }
  throw new Error(
    `README.md: the example rule's message (${template}) produces no line of the opening output. The site shows the one producing the other: change one of them.`,
  )
}

/** A recorded renderer output, from packages/rulecast/test/goldens/delivery. */
export function golden(name: string): string {
  return readSource(`packages/rulecast/test/goldens/delivery/${name}.expected.txt`)
}

/** The released version, from the CLI's package.json. */
export function version(): string {
  return JSON.parse(readSource("packages/rulecast/package.json")).version
}
