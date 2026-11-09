/**
 * Order in which approved proposals are applied: the salary first (it opens
 * the period and re-cuts the others), then by date, then by creation (seq).
 */
export interface OrderableProposal {
  seq: number;
  kind: string;
  payload: unknown;
  before: unknown;
}

interface PayloadShape {
  type?: string;
  category?: string;
  transactionDate?: string;
}

const asShape = (value: unknown): PayloadShape =>
  value && typeof value === 'object' ? value : {};

export function isSalaryCreate(p: OrderableProposal): boolean {
  const payload = asShape(p.payload);
  return (
    p.kind === 'CREATE_TRANSACTION' &&
    payload.type === 'INCOME' &&
    payload.category === 'SALARY'
  );
}

/** ISO date of the movement the proposal touches (new date, else the stored one). */
export function proposalDate(p: OrderableProposal): string {
  return (
    asShape(p.payload).transactionDate ??
    asShape(p.before).transactionDate ??
    ''
  );
}

export function sortForApply<T extends OrderableProposal>(
  proposals: readonly T[],
): T[] {
  return [...proposals].sort(
    (a, b) =>
      Number(isSalaryCreate(b)) - Number(isSalaryCreate(a)) ||
      proposalDate(a).localeCompare(proposalDate(b)) ||
      a.seq - b.seq,
  );
}
