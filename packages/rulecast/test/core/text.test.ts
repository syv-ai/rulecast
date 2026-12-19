import { describe, expect, test } from "vitest"

import { rateAgainst } from "../../src/core/text"

describe("rateAgainst", () => {
  test("two decimals when they show which side of the limit the rate is on", () => {
    expect(rateAgainst(1 / 3, 0.5)).toBe("0.33")
  })

  test("as many more as it takes not to read as equal to the limit it broke", () => {
    expect(rateAgainst(126 / 250, 0.5)).toBe("0.504")
    expect(rateAgainst(0.49996, 0.5)).toBe("0.49996")
  })
})
