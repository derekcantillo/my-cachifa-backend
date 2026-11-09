/**
 * How the assistant writes figures for Derek (es-CO): thousands with dots and
 * decimals with a comma. The number-grounding verifier parses the same format,
 * so a figure written by a template always matches its source value.
 */

const THOUSANDS = /\B(?=(\d{3})+(?!\d))/g;

/** `4539024.4` → `"4.539.024"` (whole pesos, no currency sign). */
export function formatCop(amount: number): string {
  const rounded = Math.round(amount);
  const sign = rounded < 0 ? '-' : '';
  return sign + String(Math.abs(rounded)).replace(THOUSANDS, '.');
}

/** `30.46` → `"30,5 %"`; `30` → `"30 %"`. */
export function formatPct(value: number, decimals = 1): string {
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  const [whole, fraction] = Math.abs(rounded).toFixed(decimals).split('.');
  const sign = rounded < 0 ? '-' : '';
  const wholeText = (whole ?? '0').replace(THOUSANDS, '.');
  const fractionText = fraction && /[1-9]/.test(fraction) ? `,${fraction}` : '';
  return `${sign}${wholeText}${fractionText} %`;
}

/** `2.34` → `"2,3"` (a plain number with a comma decimal, e.g. months). */
export function formatDecimal(value: number, decimals = 1): string {
  return formatPct(value, decimals).replace(' %', '');
}

/** Rounds to `decimals` places (for values returned in JSON). */
export function round(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}
