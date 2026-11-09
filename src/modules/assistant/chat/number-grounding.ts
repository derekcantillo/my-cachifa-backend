/**
 * Number-grounding verifier (design A.1): every amount in COP and every
 * percentage the model writes must come from a tool result of the
 * conversation or from Derek's own messages. Counts, days, months and dates
 * are not checked.
 *
 * A figure written with less precision is accepted when it is the rounding of
 * a source value at the precision it was written with: "4,5 millones" matches
 * 4.539.024, "30 %" matches 30,46. A figure the model computed itself (a
 * difference, a sum) is flagged: the numbers come from code.
 */

export type FigureKind = 'COP' | 'PCT';

export interface Figure {
  /** As written, e.g. `$4.539.024` or `30,5 %`. */
  raw: string;
  kind: FigureKind;
  /** Every reading of an ambiguous token (`1,500` → 1.5 or 1500). */
  candidates: { value: number; unit: number }[];
}

export interface GroundingResult {
  ok: boolean;
  checked: number;
  /** Figures that match no source value. */
  unverified: string[];
}

const NUMBER = /\d[\d.,]*\d|\d/g;
const BEFORE_FORBIDDEN = /[\p{L}\p{N}_/:]/u;
const AFTER_FORBIDDEN = /^(?:[/:]\d|-\d|[\p{L}_])/u;
const PERCENT = /^\s?(?:%|por\s+ciento)/i;
const MULTIPLIER =
  /^\s?(?:(mil\s+millones)|(millones|millón|millon|mill\.?|M)(?![\p{L}])|(mil)(?![\p{L}]))/iu;
const CURRENCY_AFTER = /^\s?(?:COP|pesos)(?![\p{L}])/iu;
const CURRENCY_BEFORE = /(?:\$|COP)\s?-?$/;

/** Colombian and US readings of a digit string with `.`/`,`. */
function readings(token: string): { value: number; decimals: number }[] {
  const dots = (token.match(/\./g) ?? []).length;
  const commas = (token.match(/,/g) ?? []).length;
  const out: { value: number; decimals: number }[] = [];
  const add = (thousands: string, decimal: string) => {
    const parts = token.split(decimal);
    if (parts.length > 2) return;
    const [whole = '', fraction = ''] = parts;
    const groups = whole.split(thousands);
    if (
      groups.length > 1 &&
      groups.slice(1).some((group) => group.length !== 3)
    ) {
      return;
    }
    if (fraction.includes(thousands)) return;
    const value = Number(`${groups.join('')}.${fraction || '0'}`);
    if (Number.isFinite(value)) out.push({ value, decimals: fraction.length });
  };
  if (dots === 0 && commas === 0) {
    out.push({ value: Number(token), decimals: 0 });
  } else {
    add('.', ','); // es-CO: 4.539.024,50
    add(',', '.'); // en: 4,539,024.50
  }
  // Deduplicate.
  return out.filter(
    (item, index) =>
      out.findIndex(
        (other) =>
          other.value === item.value && other.decimals === item.decimals,
      ) === index,
  );
}

/** Amounts and percentages written in `text`. */
export function extractFigures(text: string): Figure[] {
  const figures: Figure[] = [];
  for (const match of text.matchAll(NUMBER)) {
    const start = match.index ?? 0;
    const token = match[0];
    const end = start + token.length;
    const before = text.slice(Math.max(0, start - 4), start);
    const prev = text[start - 1] ?? '';
    const after = text.slice(end, end + 20);
    if (prev && BEFORE_FORBIDDEN.test(prev)) continue;
    // A thousands-separated amount never ends with a lone ".5" etc.; dates, times,
    // ranges "9/24" and identifiers are skipped.
    if (AFTER_FORBIDDEN.test(after)) {
      const multiplier = MULTIPLIER.exec(after);
      if (!multiplier) continue;
    }

    const percent = PERCENT.exec(after);
    const multiplier = percent ? null : MULTIPLIER.exec(after);
    const factor = multiplier
      ? multiplier[1]
        ? 1e9
        : multiplier[2]
          ? 1e6
          : 1e3
      : 1;
    const currency =
      CURRENCY_BEFORE.test(before) ||
      CURRENCY_AFTER.test(after) ||
      !!multiplier;
    const reads = readings(token);
    if (reads.length === 0) continue;

    let kind: FigureKind | null = null;
    if (percent) kind = 'PCT';
    else if (currency) kind = 'COP';
    else {
      // A bare number counts as an amount from 1.000 up, except a year.
      const big = reads.some((r) => r.value * factor >= 1000);
      const year = /^(19|20)\d{2}$/.test(token);
      if (big && !year) kind = 'COP';
    }
    if (!kind) continue;

    const suffix = percent?.[0] ?? multiplier?.[0] ?? '';
    const sign = /-\s?$/.test(before) ? -1 : 1;
    figures.push({
      raw: `${CURRENCY_BEFORE.test(before) ? '$' : ''}${token}${suffix}`.trim(),
      kind,
      candidates: reads.map(({ value, decimals }) => ({
        value: sign * value * factor,
        unit: factor * 10 ** -decimals,
      })),
    });
  }
  return figures;
}

/**
 * Every numeric value in the sources: JSON numbers as they are, plus every
 * figure written inside strings (template sentences, Derek's text), with all
 * their readings. Values are kept positive and negative.
 */
export function collectSourceValues(sources: unknown[]): number[] {
  const values: number[] = [];
  const visit = (value: unknown) => {
    if (typeof value === 'number' && Number.isFinite(value)) {
      values.push(value);
    } else if (typeof value === 'string') {
      // A tool result arrives as JSON text: read it as JSON when possible.
      const trimmed = value.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          visit(JSON.parse(trimmed));
          return;
        } catch {
          // Not JSON: read it as text.
        }
      }
      for (const figure of extractFigures(value)) {
        for (const candidate of figure.candidates) values.push(candidate.value);
      }
      // Bare small numbers too ("3 cuotas de 120.000" → 3 is not an amount, but
      // a source value can be cited as a percentage).
      for (const match of value.matchAll(NUMBER)) {
        for (const reading of readings(match[0])) values.push(reading.value);
      }
    } else if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (value !== null && typeof value === 'object') {
      Object.values(value).forEach(visit);
    }
  };
  sources.forEach(visit);
  return values;
}

function matches(figure: Figure, sources: number[]): boolean {
  return figure.candidates.some(({ value, unit }) => {
    const tolerance = unit / 2 + 1e-9;
    return sources.some(
      (source) =>
        Math.abs(source - value) <= tolerance ||
        Math.abs(-source - value) <= tolerance,
    );
  });
}

export function verifyNumbers(
  text: string,
  sources: unknown[],
): GroundingResult {
  const figures = extractFigures(text);
  const values = collectSourceValues(sources);
  const unverified = figures
    .filter((figure) => !matches(figure, values))
    .map((figure) => figure.raw);
  return {
    ok: unverified.length === 0,
    checked: figures.length,
    unverified: [...new Set(unverified)],
  };
}
