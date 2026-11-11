/**
 * Scope of a batch (B.2): a proposal can only touch what its batch allows.
 * A chat batch allows every kind on any account and any date;
 * an "Evaluar" batch (phase 3) narrows it to one account and a date range.
 */
export interface BatchScope {
  allowedKinds: string[];
  /** `null` = any account. A TRANSFER is allowed if one of its accounts is in the list. */
  accountIds: string[] | null;
  /** `YYYY-MM-DD` bounds, both included; `null` = open. */
  from: string | null;
  to: string | null;
}

export const MOVEMENT_KINDS = [
  'CREATE_TRANSACTION',
  'CREATE_TRANSFER',
  'UPDATE_TRANSACTION',
  'DELETE_TRANSACTION',
] as const;
export type MovementKind = (typeof MOVEMENT_KINDS)[number];

/** In `allowedKinds`: every kind the assistant can propose. */
export const ANY_KIND = '*';

export const CHAT_SCOPE: BatchScope = {
  allowedKinds: [ANY_KIND],
  accountIds: null,
  from: null,
  to: null,
};

/** Returns why the proposal is out of scope, or `null` if it is inside. */
export function scopeViolation(
  scope: BatchScope,
  kind: string,
  accountIds: readonly string[],
  /** `YYYY-MM-DD` (Bogotá) of the movement(s) it touches. */
  days: readonly string[],
): string | null {
  if (
    !scope.allowedKinds.includes(ANY_KIND) &&
    !scope.allowedKinds.includes(kind)
  ) {
    return `This batch does not allow ${kind} proposals`;
  }
  if (
    scope.accountIds &&
    accountIds.length > 0 &&
    !accountIds.some((id) => scope.accountIds?.includes(id))
  ) {
    return 'This batch is limited to other accounts';
  }
  for (const day of days) {
    if ((scope.from && day < scope.from) || (scope.to && day > scope.to)) {
      return `${day} is outside the range of this batch`;
    }
  }
  return null;
}
