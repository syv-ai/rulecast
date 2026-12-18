/**
 * The earliest and latest of ISO timestamps or ISO week keys. Both sort chronologically as plain
 * strings, so they are compared as strings: Math.min and Math.max would turn them into NaN.
 */

/** The earliest of `values`, which must not be empty. */
export function earliest(values: readonly string[]): string {
  // biome-ignore lint/complexity/useMathMinMax: strings, not numbers.
  return values.reduce((first, value) => (value < first ? value : first))
}

/** The latest of `values`, which must not be empty. */
export function latest(values: readonly string[]): string {
  // biome-ignore lint/complexity/useMathMinMax: strings, not numbers.
  return values.reduce((last, value) => (value > last ? value : last))
}
