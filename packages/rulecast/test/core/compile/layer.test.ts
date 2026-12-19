import { describe, expect, test } from "vitest"

import { LAYERS, layerOf } from "../../../src/core/compile/layer"
import { createRegistry } from "../../../src/core/detection/registry"
import { builtinDetectors } from "../../../src/detectors"
import { rule } from "../../helpers/rules"

const registry = createRegistry([...builtinDetectors])
const command = { kind: "command", config: { run: ["x"], output: "exit" }, captures: [] }

describe("layerOf", () => {
  test("maps each rule kind", () => {
    expect(layerOf(rule({ id: "s", detector: null, enforcedBy: { kind: "structure", note: "n" } }), registry)).toBe(
      "structure",
    )
    expect(
      layerOf(
        rule({ id: "e", detector: null, enforcedBy: { kind: "external", run: ["x"], proof: command } }),
        registry,
      ),
    ).toBe("external")
    expect(layerOf(rule({ id: "d" }), registry)).toBe("detector")
    expect(layerOf(rule({ id: "j", detector: { kind: "llm", config: {}, captures: [] } }), registry)).toBe("judgment")
    expect(layerOf(rule({ id: "g", detector: null }), registry)).toBe("guidance")
  })

  test("the ladder runs from structure to guidance", () => {
    expect(LAYERS).toEqual(["structure", "external", "detector", "judgment", "guidance"])
  })
})
