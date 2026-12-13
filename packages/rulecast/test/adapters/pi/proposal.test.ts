import { describe, expect, it } from "vitest"
import { reconstructPiEdit } from "../../../src/adapters/pi/proposal"

const edit = (oldText: string, newText: string) => ({ oldText, newText })
const inserted = (proposal: ReturnType<typeof reconstructPiEdit>) =>
  proposal?.inserts.map(([start, end]) => proposal.content.slice(start, end))

describe("Pi edit proposals", () => {
  it("matches every edit against the original and marks only explicit replacement text", () => {
    const proposal = reconstructPiEdit("one\ntwo\nthree\n", { edits: [edit("three", "one"), edit("one", "four")] })
    expect(proposal?.content).toBe("four\ntwo\none\n")
    expect(inserted(proposal)).toEqual(["four", "one"])
  })

  it("does not reconstruct overlapping, missing, empty or fuzzy-ambiguous replacements", () => {
    for (const edits of [
      [edit("one two", "x"), edit("two", "y")],
      [edit("one", "x"), edit("missing", "y")],
      [edit("", "x")],
    ])
      expect(reconstructPiEdit("one two", { edits })).toBeNull()
    expect(reconstructPiEdit("‘one’\n'one'\n", { edits: [edit("'one'", "x")] })).toBeNull()
  })

  it("preserves untouched BOM and mixed endings while converting new text to the touched line ending", () => {
    const proposal = reconstructPiEdit("\ufeffone\r\ntwo\nthree\r\n", {
      edits: [edit("one", "four\nfive"), edit("three", "six")],
    })
    expect(proposal?.content).toBe("\ufefffour\r\nfive\r\ntwo\nsix\r\n")
    expect(inserted(proposal)).toEqual(["four\r\nfive", "six"])
  })

  it("normalizes fuzzy touched lines but never attributes their preserved context to the edit", () => {
    const proposal = reconstructPiEdit("keep ‘quote’  \r\n‘one’ and ‘two’  \r\nlast  \n", {
      edits: [edit("'one'", "ONE"), edit("‘two’", "TWO")],
    })
    expect(proposal?.content).toBe("keep ‘quote’  \r\nONE and TWO\r\nlast  \n")
    expect(inserted(proposal)).toEqual(["ONE", "TWO"])
  })

  it("accepts native prepared and legacy argument shapes without mutating input", () => {
    for (const edits of [edit("one", "two"), JSON.stringify([edit("one", "two")])]) {
      const input = { edits }
      expect(reconstructPiEdit("one", input)?.content).toBe("two")
      expect(input.edits).toBe(edits)
    }
    expect(reconstructPiEdit("one", edit("one", "two"))?.content).toBe("two")
  })
})
