/** Money as integer cents, so "1650000.00" and 1650000 compare exactly. */
export function toCents(value: string | number): number {
  if (typeof value === 'number') return Math.round(value * 100);
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!match) throw new Error(`Invalid amount: ${value}`);
  const [, sign, integer, fraction = ''] = match;
  const cents = Number(integer) * 100 + Number(fraction.padEnd(2, '0'));
  return sign ? -cents : cents;
}

export const fromCents = (cents: number) => cents / 100;

export function formatMoney(cents: number): string {
  return new Intl.NumberFormat('es-CO', {
    style: 'currency',
    currency: 'COP',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(cents / 100);
}

const DAY_KEY = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Bogota',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** `YYYY-MM-DD` of an instant in Bogotá. */
export function bogotaDayKey(date: Date | string = new Date()): string {
  return DAY_KEY.format(typeof date === 'string' ? new Date(date) : date);
}

/**
 * How the app stores a day picked in a date field (web `fromDateInputValue`):
 * noon in Bogotá, so the day never drifts across a period boundary.
 */
export function bogotaNoon(dayKey: string): string {
  return new Date(`${dayKey}T12:00:00-05:00`).toISOString();
}

export function addDays(dayKey: string, days: number): string {
  const date = new Date(`${dayKey}T12:00:00-05:00`);
  return bogotaDayKey(new Date(date.getTime() + days * 86_400_000));
}

export function daysBetween(a: string, b: string): number {
  return Math.round(
    (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000,
  );
}

export function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size)
    chunks.push(items.slice(i, i + size));
  return chunks;
}
