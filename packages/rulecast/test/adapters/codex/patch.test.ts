import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { codexPatchPaths, reconstructCodexPatch } from "../../../src/adapters/codex/patch"

const patch = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n")

let cwd: string
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "rulecast-codex-patch-"))
})
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

const file = (name: string) => join(cwd, name)
const seed = (name: string, content: string) => writeFile(file(name), content)

describe("read-only Codex patch reconstruction", () => {
  test("reconstructs every file, including additions, replacements and deletions without writing", async () => {
    await seed("second.ts", "keep\nold\ntail\n")
    await seed("deleted.ts", "delete me\n")
    const result = await reconstructCodexPatch(
      patch(
        "*** Add File: first.ts",
        "+new",
        "+",
        "*** Update File: second.ts",
        "@@",
        " keep",
        "-old",
        "+changed",
        " tail",
        "*** Delete File: deleted.ts",
      ),
      cwd,
    )
    expect(result).toEqual([
      { file: file("first.ts"), before: null, proposal: { content: "new\n\n", inserts: [[0, 5]] } },
      {
        file: file("second.ts"),
        before: "keep\nold\ntail\n",
        proposal: { content: "keep\nchanged\ntail\n", inserts: [[5, 13]] },
      },
      { file: file("deleted.ts"), before: "delete me\n", proposal: { content: "", inserts: [] } },
    ])
    expect((await readdir(cwd)).sort()).toEqual(["deleted.ts", "second.ts"])
    expect(await readFile(file("second.ts"), "utf8")).toBe("keep\nold\ntail\n")
    expect(await readFile(file("deleted.ts"), "utf8")).toBe("delete me\n")
  })

  test("moves retain source and destination snapshots and only mark added lines", async () => {
    await seed("old name.ts", "header\nkeep\nold\nend\n")
    await seed("new name.ts", "overwritten\n")
    const input = patch(
      "*** Update File: old name.ts",
      "*** Move to: new name.ts",
      "@@ header",
      " keep",
      "-old",
      "+new",
      " end",
    )
    expect(await reconstructCodexPatch(input, cwd)).toEqual([
      {
        file: file("new name.ts"),
        sourceFile: file("old name.ts"),
        before: "header\nkeep\nold\nend\n",
        destinationBefore: "overwritten\n",
        proposal: { content: "header\nkeep\nnew\nend\n", inserts: [[12, 16]] },
      },
    ])
    expect(codexPatchPaths(input)).toEqual(["old name.ts", "new name.ts"])
    expect(await readFile(file("old name.ts"), "utf8")).toBe("header\nkeep\nold\nend\n")
    expect(await readFile(file("new name.ts"), "utf8")).toBe("overwritten\n")
  })

  test("repeated paths use previous in-memory results, including moves and deletes", async () => {
    const result = await reconstructCodexPatch(
      patch(
        "*** Add File: a.ts",
        "+one",
        "*** Update File: ./a.ts",
        "*** Move to: b.ts",
        "@@",
        " one",
        "+two",
        "*** Update File: b.ts",
        "@@",
        "-two",
        "+three",
        "*** Delete File: b.ts",
        "*** Add File: b.ts",
        "+last",
      ),
      cwd,
    )
    expect(result).toEqual([
      { file: file("a.ts"), before: null, proposal: { content: "one\n", inserts: [[0, 4]] } },
      {
        file: file("b.ts"),
        sourceFile: file("a.ts"),
        before: "one\n",
        destinationBefore: null,
        proposal: { content: "one\ntwo\n", inserts: [[4, 8]] },
      },
      { file: file("b.ts"), before: "one\ntwo\n", proposal: { content: "one\nthree\n", inserts: [[4, 10]] } },
      { file: file("b.ts"), before: "one\nthree\n", proposal: { content: "", inserts: [] } },
      { file: file("b.ts"), before: null, proposal: { content: "last\n", inserts: [[0, 5]] } },
    ])
    expect(await readdir(cwd)).toEqual([])
  })

  test("multiple contextual chunks preserve gaps and use final UTF-16 offsets", async () => {
    await seed("a", "😀\nfirst\nold\ngap\nsecond\nold\nend\n")
    expect(
      await reconstructCodexPatch(
        patch("*** Update File: a", "@@ first", "-old", "+longer", " gap", "@@ second", "-old", "+x", " end"),
        cwd,
      ),
    ).toEqual([
      {
        file: file("a"),
        before: "😀\nfirst\nold\ngap\nsecond\nold\nend\n",
        proposal: {
          content: "😀\nfirst\nlonger\ngap\nsecond\nx\nend\n",
          inserts: [
            [9, 16],
            [27, 29],
          ],
        },
      },
    ])
  })

  test("identical removed and contextual lines remain distinct", async () => {
    await seed("a", "same\nsame\nend\n")
    expect(
      await reconstructCodexPatch(patch("*** Update File: a", "@@", "-same", " same", "+new", " end"), cwd),
    ).toEqual([
      { file: file("a"), before: "same\nsame\nend\n", proposal: { content: "same\nnew\nend\n", inserts: [[5, 9]] } },
    ])
  })

  test("EOF anchors disambiguate repeated lines and pure additions append", async () => {
    await seed("a", "old\nmiddle\nold\n")
    expect(
      await reconstructCodexPatch(
        patch("*** Update File: a", "@@", "-old", "+new", "*** End of File", "@@", "+tail"),
        cwd,
      ),
    ).toEqual([
      {
        file: file("a"),
        before: "old\nmiddle\nold\n",
        proposal: { content: "old\nmiddle\nnew\ntail\n", inserts: [[11, 20]] },
      },
    ])
  })

  test("preserves mixed line endings and uses the first ending for inserted lines", async () => {
    await seed("a", "keep\r\nold\nend")
    const input = patch("*** Update File: a", "@@", " keep", "-old", "+new", " end").replaceAll("\n", "\r\n")
    expect(await reconstructCodexPatch(input, cwd)).toEqual([
      {
        file: file("a"),
        before: "keep\r\nold\nend",
        proposal: { content: "keep\r\nnew\r\nend\r\n", inserts: [[6, 11]] },
      },
    ])
  })

  test("fuzzy context is preserved rather than rewritten or marked inserted", async () => {
    await seed("a", "  title—  \r\nold\r\n  end  \r\n")
    expect(await reconstructCodexPatch(patch("*** Update File: a", "@@ title-", "-old", "+new", " end"), cwd)).toEqual([
      {
        file: file("a"),
        before: "  title—  \r\nold\r\n  end  \r\n",
        proposal: { content: "  title—  \r\nnew\r\n  end  \r\n", inserts: [[12, 17]] },
      },
    ])
  })

  test("trailing empty context sentinels do not invent an extra line", async () => {
    await seed("a", "old\n")
    expect(await reconstructCodexPatch(patch("*** Update File: a", "@@", "-old", "+new", " "), cwd)).toEqual([
      { file: file("a"), before: "old\n", proposal: { content: "new\n", inserts: [[0, 4]] } },
    ])
  })

  test("deletion-only edits and normalized existing newlines are not inserts", async () => {
    await seed("a", "keep\nold\ntail")
    expect(await reconstructCodexPatch(patch("*** Update File: a", "@@", " keep", "-old"), cwd)).toEqual([
      { file: file("a"), before: "keep\nold\ntail", proposal: { content: "keep\ntail\n", inserts: [] } },
    ])
  })

  test("additions can replace existing files and accept native heredoc wrappers", async () => {
    await seed("a", "previous")
    const input = `<<'EOF'\n${patch("*** Add File: a", "+replacement")}\nEOF\n`
    expect(await reconstructCodexPatch(input, cwd)).toEqual([
      { file: file("a"), before: "previous", proposal: { content: "replacement\n", inserts: [[0, 12]] } },
    ])
  })

  test("missing, ambiguous, malformed and unreadable inputs fail open without partial results or writes", async () => {
    await seed("a", "same\nsame\n")
    await writeFile(file("binary"), Buffer.from([255]))
    for (const input of [
      "not a patch",
      patch(),
      patch("*** Update File: missing", "@@", "-old", "+new"),
      patch("*** Delete File: missing"),
      patch("*** Update File: a", "@@", "-same", "+new"),
      patch("*** Update File: a", "@@ same", "+new"),
      patch("*** Update File: a", "@@", "-absent", "+new"),
      patch("*** Update File: a", "@@"),
      patch("*** Update File: a", "*** Move to: b"),
      patch("*** Add File: created", "+text", "*** Update File: a", "bad"),
      patch("*** Add File: created", "+text", "*** Delete File: missing"),
      patch("*** Update File: binary", "@@", "+new"),
      patch("*** Update File: .", "@@", "+new"),
      patch("*** Add File: bad\0path", "+new"),
      patch("*** Update File: a", "@@", "-same", "+new", "*** End of File", "+invalid"),
    ]) {
      expect(await reconstructCodexPatch(input, cwd), input).toBeNull()
    }
    expect((await readdir(cwd)).sort()).toEqual(["a", "binary"])
    expect(await readFile(file("a"), "utf8")).toBe("same\nsame\n")
    expect(codexPatchPaths(patch("*** Add File: a", "not an added line"))).toEqual([])
  })
})
