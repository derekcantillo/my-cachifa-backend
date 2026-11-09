import { TransactionType } from '@prisma/client';

/**
 * What a movement does to each account's balance, in whole cents (integers, so
 * sums are exact). The same rules as `AccountsService`: some types add, others
 * subtract; a TRANSFER subtracts at its origin and adds at its destination;
 * and a movement dated before an account's anchor is already inside the
 * anchor balance, so it moves nothing there.
 */

export interface MovementShape {
  type: TransactionType;
  /** Pesos, as stored (2 decimals). */
  amount: number;
  accountId: string | null;
  toAccountId: string | null;
  transactionDate: Date;
}

/** `account id → initialBalanceDate` (null = counts all history). */
export type AnchorMap = ReadonlyMap<string, Date | null>;

/** Signed cents per account id. */
export type Effects = Record<string, number>;

const INCREASING: TransactionType[] = [
  TransactionType.INCOME,
  TransactionType.LOAN_REPAYMENT,
];
const DECREASING: TransactionType[] = [
  TransactionType.EXPENSE,
  TransactionType.SAVING,
  TransactionType.DEBT_PAYMENT,
  TransactionType.LOAN_GIVEN,
  TransactionType.TRANSFER,
  TransactionType.FINANCED_PURCHASE,
];

export const toCents = (pesos: number): number => Math.round(pesos * 100);

function counts(accountId: string, date: Date, anchors: AnchorMap): boolean {
  const anchor = anchors.get(accountId) ?? null;
  return anchor === null || date >= anchor;
}

export function balanceEffects(
  movement: MovementShape,
  anchors: AnchorMap,
): Effects {
  const cents = toCents(movement.amount);
  const effects: Effects = {};
  const add = (accountId: string | null, signed: number) => {
    if (!accountId || !counts(accountId, movement.transactionDate, anchors)) {
      return;
    }
    effects[accountId] = (effects[accountId] ?? 0) + signed;
  };
  if (INCREASING.includes(movement.type)) add(movement.accountId, cents);
  if (DECREASING.includes(movement.type)) add(movement.accountId, -cents);
  if (movement.type === TransactionType.TRANSFER) {
    add(movement.toAccountId, cents);
  }
  return effects;
}

/** `a + sign × b`, dropping zeros. */
export function combineEffects(
  a: Effects,
  b: Effects,
  sign: 1 | -1 = 1,
): Effects {
  const result: Effects = { ...a };
  for (const [id, cents] of Object.entries(b)) {
    result[id] = (result[id] ?? 0) + sign * cents;
  }
  for (const id of Object.keys(result)) {
    if (result[id] === 0) delete result[id];
  }
  return result;
}

/** Effect of changing `before` into `after` (either may be absent: create / delete). */
export function changeEffects(
  before: MovementShape | null,
  after: MovementShape | null,
  anchors: AnchorMap,
): Effects {
  return combineEffects(
    after ? balanceEffects(after, anchors) : {},
    before ? balanceEffects(before, anchors) : {},
    -1,
  );
}

/** Types that count as spent in a budget (same as the budget recalculation). */
export const BUDGET_SPENT_TYPES: TransactionType[] = [
  TransactionType.EXPENSE,
  TransactionType.DEBT_PAYMENT,
];
