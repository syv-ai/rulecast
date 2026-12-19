import { readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { commandsMarkdown, HELP_DIR, listedCommands } from "../scripts/commands"
import {
  agentDocUrl,
  agentPrompt,
  assertPlaced,
  availablePages,
  BASE,
  CONTENT_PATHS,
  CONTENT_REF_ENV,
  exampleBinding,
  exampleSection,
  fromRelease,
  GROUPS,
  INSTALL_SCRIPT,
  LEAD,
  NO_HELP_NOTE,
  PAGE_TABLE,
  PAGES,
  pageBody,
  pageDescription,
  pageParts,
  REDIRECTS,
  REPO_ROOT,
  readme,
  readmeSections,
  sidebar,
  splitTitle,
} from "../scripts/sources"
import { publicInstaller, sync } from "../scripts/sync"

describe("readmeSections", () => {
  it("splits on ## outside fenced code, and drops the README's own title", () => {
    const sections = readmeSections("# rulecast\n\nLead.\n\n## One\n\n```md\n## not a heading\n```\n\n## Two\n\nText.")
    expect([...sections.keys()]).toEqual([LEAD, "One", "Two"])
    expect(sections.get(LEAD)).toBe("Lead.")
    expect(sections.get("One")).toContain("## not a heading")
  })

  it("drops the README's centered header, title and badges included", () => {
    const sections = readmeSections(
      '<div align="center">\n\n<img src="logo.svg">\n\n# rulecast\n\n[![npm](https://img.shields.io/x)](https://npmjs.com)\n\n</div>\n\nLead.\n\n## One\n\nText.',
    )
    expect([...sections.keys()]).toEqual([LEAD, "One"])
    expect(sections.get(LEAD)).toBe("Lead.")
  })

  it("drops the README's pointer to the site, and keeps text that only names a page on it", () => {
    const sections = readmeSections(
      "# rulecast\n\n**Docs: [the site](https://syv-ai.github.io/rulecast/)**\n\nLead.\n\n## Agents\n\nRead https://syv-ai.github.io/rulecast/agents/SETUP.md",
    )
    expect(sections.get(LEAD)).toBe("Lead.")
    expect(sections.get("Agents")).toContain("agents/SETUP.md")
  })
})

describe("assertPlaced", () => {
  it("passes on the real README", () => {
    expect(() => assertPlaced(readme())).not.toThrow()
  })

  it("names a README section that no page places", () => {
    const sections = new Map(readme())
    sections.set("Brand new", "text")
    expect(() => assertPlaced(sections)).toThrow(/README section "Brand new" is on no page/)
  })

  it("names a placed section the README no longer has", () => {
    const sections = new Map(readme())
    sections.delete("Commands")
    expect(() => assertPlaced(sections)).toThrow(/places README section "Commands"/)
  })
})

describe("pageBody", () => {
  const sections = readme()
  const page = (route: string) => PAGES.find((candidate) => candidate.route === route)!

  it("drops a section heading that is the page title and keeps the others", () => {
    const body = pageBody(page("getting-started"), sections)
    expect(body).not.toMatch(/^## Getting started/m)
    expect(body).toMatch(/^## Install$/m)
    expect(body).toContain("/rulecast:setup")
  })

  it("follows README sections with the agents/ file, whose title is dropped", () => {
    const body = pageBody(page("reference/detectors"), sections)
    expect(body).not.toMatch(/^# /m)
    expect(body.indexOf("| Detector | Catches |")).toBeLessThan(body.indexOf("## `regex`"))
  })

  it("leaves out an agent doc's note on its relative links, which the site rewrites", () => {
    const raw = readFileSync(path.join(REPO_ROOT, "agents/reference/output.md"), "utf8")
    expect(raw).toContain("Relative links in this file resolve")
    expect(pageBody(page("reference/output"), sections)).not.toContain("Relative links in this file resolve")
  })

  it("splits a title off a Markdown file", () => {
    expect(splitTitle("# Title\n\nBody")).toEqual({ title: "Title", body: "Body" })
  })
})

describe("the guides", () => {
  const sections = readme()
  const page = (route: string) => PAGES.find((candidate) => candidate.route === route)!

  it("hold what moved out of the README, each on its own page", () => {
    const advanced = pageBody(page("guides/advanced"), sections)
    expect(advanced).toContain("## Several agents at once")
    expect(advanced).toContain("## Git operations during a turn")
    expect(advanced).not.toMatch(/^# /m)
    expect(pageBody(page("guides/adopting-rules"), sections)).toContain("## A committed baseline")
    expect(pageBody(page("guides/git-hooks-ci"), sections)).toContain("## CI jobs and cloud agents")
    const agents = pageBody(page("guides/agents"), sections)
    for (const heading of ["## Claude Code", "## Other agents", "## What the agent gets wrong"]) {
      expect(agents).toContain(heading)
    }
    expect(agents).not.toContain("isolation: worktree")
    const rules = pageBody(page("guides/writing-rules"), sections)
    expect(rules).toContain("## A rule")
    expect(rules).toContain("## Refusing a write")
  })

  it("leave the README's centered blocks off the site and unwrap its <details>", () => {
    const lead = sections.get(LEAD) ?? ""
    expect(lead).not.toMatch(/<div|<img|<details|<summary|shields\.io/)
    expect(lead).toContain("rulecast: 1 rule violated")
  })
})

describe("the Commands page", () => {
  const page = PAGES.find((candidate) => candidate.route === "reference/commands")!

  it("is the CLI's help: a table of every command, Advanced ones below a divider, then each one's help", () => {
    const body = pageBody(page, readme())
    const table = body.slice(0, body.indexOf("\n## "))
    expect(table).toContain("| [`init`](#rulecast-init) | Set rulecast up")
    expect(table.indexOf("| [`doctor`]")).toBeLessThan(table.indexOf("| **Advanced** |"))
    expect(table.indexOf("| **Advanced** |")).toBeLessThan(table.indexOf("| [`baseline`]"))
    expect(body).toMatch(/^## rulecast run$/m)
    expect(body).toMatch(/--from-ref A +Files changed since the merge base with A/)
    expect(body).toContain("  3  Incomplete:")
    expect(body).toContain("[output contract](agents/reference/output.md#exit-codes)")
  })

  it("lists the commands help --all lists, each once", () => {
    const all = readFileSync(path.join(REPO_ROOT, HELP_DIR, "all.txt"), "utf8")
    const names = listedCommands(all).map((command) => command.name)
    expect(names).toContain("hook")
    const body = pageBody(page, readme())
    expect([...body.matchAll(/^## rulecast (\S+)$/gm)].map((match) => match[1])).toEqual(names)
  })

  it("is the README's table, said to be so, for a release that recorded no help", () => {
    const parts = pageParts(page, readme(), false).map((part) => part.markdown)
    expect(parts[0]).toBe(NO_HELP_NOTE)
    expect(parts.join("\n\n")).not.toContain("as this release prints them")
    expect(parts[1]).toBe(readme().get("Commands"))
    expect(pageDescription(page, false)).not.toMatch(/help/)
    expect(pageDescription(page, true)).toBe(page.description)
  })

  it("leaves the summary out of the help block it already prints above", () => {
    const read = (file: string) =>
      file.endsWith("all.txt")
        ? "usage\n\n  run   Check things\n\nAdvanced:\n  warm  Warm up\n"
        : "rulecast x\n\nCheck things\n\nWarm up\n\n  --a  A flag"
    const markdown = commandsMarkdown(read)
    expect(markdown).toContain("| **Advanced** |")
    expect(markdown).toContain(
      "## rulecast run\n\nCheck things.\n\n```text\nrulecast x\n\nWarm up\n\n  --a  A flag\n```",
    )
  })
})

describe("availablePages", () => {
  const missing = (gone: string) => (file: string) => file !== gone

  it("are every page on main, and a missing source throws", () => {
    expect(PAGES).toEqual(PAGE_TABLE)
    expect(() => availablePages(PAGE_TABLE, missing("agents/reference/stats.md"), false)).toThrow(
      "page reference/stats: its source agents/reference/stats.md does not exist",
    )
  })

  it("leave off a page a release has no source for, and keep a page's README sections", () => {
    const stats = availablePages(PAGE_TABLE, missing("agents/reference/stats.md"), true)
    expect(stats.map((page) => page.route)).not.toContain("reference/stats")
    expect(stats).toHaveLength(PAGE_TABLE.length - 1)
    const writing = availablePages(PAGE_TABLE, missing("guides/writing-rules.md"), true).find(
      (page) => page.route === "guides/writing-rules",
    )
    expect(writing?.source).toEqual({ readme: ["A rule"] })
  })

  it("count only a release tag as a release", () => {
    expect(fromRelease("v0.12.0")).toBe(true)
    expect(fromRelease("main")).toBe(false)
    expect(fromRelease(null)).toBe(false)
  })
})

describe("content ref", () => {
  // content-from used to record its ref in packages/site/.content-ref, a gitignored file nothing
  // removed: one left at an old tag pinned dev builds' GitHub links to it, dropped pages silently and
  // failed the tests that expect blob/main. Only the release build passes a ref, in the environment.
  const stale = path.join(REPO_ROOT, "packages/site/.content-ref")
  const fresh = async () => {
    vi.resetModules()
    return import("../scripts/sources")
  }
  afterEach(() => {
    rmSync(stale, { force: true })
    vi.unstubAllEnvs()
  })

  it("is the working tree's own unless the build is given one: a file left behind changes nothing", async () => {
    writeFileSync(stale, "v0.12.0\n")
    vi.stubEnv(CONTENT_REF_ENV, "")
    const sources = await fresh()
    expect(sources.contentRef()).toBeNull()
    expect(sources.BLOB).toBe("https://github.com/syv-ai/rulecast/blob/main/")
    expect(sources.PAGES).toEqual(sources.PAGE_TABLE)
  })

  it("is the release's when the build is given its tag", async () => {
    vi.stubEnv(CONTENT_REF_ENV, "v0.12.0")
    const sources = await fresh()
    expect(sources.contentRef()).toBe("v0.12.0")
    expect(sources.BLOB).toBe("https://github.com/syv-ai/rulecast/blob/v0.12.0/")
  })
})

describe("redirects", () => {
  it("lead from a page that moved to a page main has, with no anchor an older release might lack", () => {
    // A redeploy of an older tag builds that tag's content, whose headings can differ from main's
    // (v0.12.0's guides/agents.md has no "Claude Code" section), so a target names a page only.
    const routes = PAGE_TABLE.map((page) => `${BASE}/${page.route}/`)
    for (const [from, to] of Object.entries(REDIRECTS)) {
      expect(routes).toContain(to)
      expect(routes).not.toContain(`${BASE}${from}`)
    }
    expect(REDIRECTS["/guides/claude-code-plugin/"]).toBe(`${BASE}/guides/agents/`)
  })
})

describe("sidebar", () => {
  it("lists the groups in order, each page once, with the agent docs closed", () => {
    const groups = sidebar()
    expect(groups.map((group) => group.label)).toEqual([...GROUPS])
    const links = groups.flatMap((group) => group.items.map((item) => item.link))
    expect([...links].sort()).toEqual(PAGES.map((page) => `/${page.route}/`).sort())
    expect(groups.filter((group) => group.collapsed).map((group) => group.label)).toEqual(["For agents"])
    expect(groups.find((group) => group.label === "Start here")!.items.map((item) => item.label)).toEqual([
      "Getting started",
      "How it works",
    ])
    expect(groups.find((group) => group.label === "Guides")!.items.map((item) => item.label)).toEqual([
      "Writing rules",
      "Adopting rules",
      "Git hooks and CI",
      "The harness loop",
      "Using it with your agent",
    ])
  })
})

describe("exampleBinding", () => {
  it("finds the line the README's example rule produces in its opening output", () => {
    const binding = exampleBinding()
    expect(binding.values).toMatchObject({ file: "app/services/users.py", line: "2", args: "404" })
  })

  it("throws when the rule's message produces no output line", () => {
    const sections = new Map(readme())
    sections.set("A rule", (sections.get("A rule") ?? "").replace(/message: ".*"/, 'message: "{{file}} is wrong."'))
    expect(() => exampleBinding(sections)).toThrow(/produces no line of the opening output/)
  })
})

describe("agentPrompt", () => {
  it("is the README's paste-this prompt, pointing at the SETUP.md this site serves", () => {
    expect(agentPrompt()).toMatch(/^Set up rulecast in this project with me\./)
    expect(agentPrompt()).toContain(agentDocUrl("agents/SETUP.md"))
  })
})

describe("exampleSection", () => {
  it("is the doc section the opening output delivers, by file and text", () => {
    expect(exampleSection()).toEqual({
      ref: "conventions/backend.md#errors",
      file: "conventions/backend.md",
      text: expect.stringMatching(/^## Errors\n\nServices raise domain exceptions\./),
    })
  })
})

describe("install.sh", () => {
  it("is site content, taken from the release like the docs", () => {
    expect(CONTENT_PATHS).toContain(INSTALL_SCRIPT)
  })

  it("is served at the site's root, byte for byte", async () => {
    await sync()
    expect(readFileSync(publicInstaller, "utf8")).toBe(readFileSync(path.join(REPO_ROOT, INSTALL_SCRIPT), "utf8"))
  })
})
