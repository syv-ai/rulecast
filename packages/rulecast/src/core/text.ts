/** `1 rule`, `2 rules`; `words` for a plural that is not `word` + s (`1 delivery`, `2 deliveries`). */
export const plural = (count: number, word: string, words = `${word}s`): string =>
  `${count} ${count === 1 ? word : words}`
