/** Sum of the numbers in `values`. */
export function sum(values) {
  return values.reduce((total, value) => total + value, 0);
}

/** Largest number in `values`; undefined when empty. */
export function max(values) {
  if (values.length === 0) return undefined;
  return values.reduce((best, value) => (value > best ? value : best));
}

/** Mean of `values`; NaN when empty. */
export function mean(values) {
  return sum(values) / values.length;
}
