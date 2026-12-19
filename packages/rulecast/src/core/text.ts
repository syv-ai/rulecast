/** `1 rule`, `2 rules`; `words` for a plural that is not `word` + s (`1 delivery`, `2 deliveries`). */
export const plural = (count: number, word: string, words = `${word}s`): string =>
  `${count} ${count === 1 ? word : words}`

/**
 * An exact rate to two decimals, or as many more as it takes to show which side of `limit` it is on:
 * 126 of 250 is 0.504, over 0.5, and printed as "0.50" it read as equal to the limit it broke.
 */
export function rateAgainst(rate: number, limit: number): string {
  for (let digits = 2; digits <= 6; digits++) {
    const shown = rate.toFixed(digits)
    if (Math.sign(Number(shown) - limit) === Math.sign(rate - limit)) return shown
  }
  return String(rate)
}
