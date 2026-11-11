import type { Category } from '@prisma/client';
import type { Effects } from '../lib/balance-effect';

export interface AccountPreview {
  id: string;
  name: string;
  type: string;
  balanceBefore: number;
  balanceAfter: number;
  delta: number;
  /** `false` when the movement is dated before the account's anchor: it is already inside the bank balance. */
  movesBalance: boolean;
}

export interface BudgetPreview {
  periodId: string;
  periodLabel: string;
  category: Category;
  limit: number;
  spent: number;
  spentAfter: number;
  overLimitAfter: boolean;
}

/** One field that a proposal changes, for the review table. */
export interface FieldChange {
  field: string;
  before: unknown;
  after: unknown;
}

/** The effect of a proposal, computed by code (B.5). */
export interface ProposalPreview {
  accounts: AccountPreview[];
  budgets: BudgetPreview[];
  /** Ids of every account the proposal touches (for the balance check). */
  accountIds: string[];
  /** Day(s) of the movement(s), `YYYY-MM-DD` Bogotá. */
  days: string[];
  warnings: string[];
  /** What changes, field by field (products, goals, rules…). */
  changes?: FieldChange[];
  /** One line saying what will happen, in Spanish, built by code. */
  summary?: string;
}

export interface PreparedProposal<B = unknown> {
  kind: string;
  /** What the service will receive, plus the target id when it edits something. */
  payload: Record<string, unknown>;
  preview: ProposalPreview;
  /** Snapshot of the target before applying (to restore it and to show the diff). */
  before: B | null;
  targetId: string | null;
  /** `updatedAt` of the target when proposed: the stale check before applying. */
  targetUpdatedAt: Date | null;
}

export interface AppliedProposal {
  targetId: string;
  targetUpdatedAt: Date | null;
  inverse: Record<string, unknown>;
  /** Signed cents per account, from the real results (not the preview). */
  effects: Effects;
}

export type RevertResult =
  | { ok: true; targetId: string | null; targetUpdatedAt: Date | null }
  | { ok: false; conflict: string };

/** What the engine knows of a stored proposal. */
export interface StoredProposal {
  kind: string;
  payload: unknown;
  before: unknown;
  targetId: string | null;
  targetUpdatedAt: Date | null;
  inverse?: unknown;
}

/**
 * One family of proposals: applies them through the existing services and
 * knows their inverse. The model never reaches this; the engine does, after
 * Derek approves.
 */
export interface ProposalHandler {
  readonly kinds: readonly string[];
  apply(proposal: StoredProposal): Promise<AppliedProposal>;
  revert(proposal: StoredProposal): Promise<RevertResult>;
  /**
   * For proposals that edit or delete something that already exists: its
   * `updatedAt` now (`null` = gone). The engine refuses to apply if it differs
   * from `targetUpdatedAt`. `undefined` = no stale check for this kind.
   */
  currentVersion(proposal: StoredProposal): Promise<Date | null | undefined>;
}

/** Why a proposal cannot be made (shown to the model as a tool error). */
export class ProposalRejectedError extends Error {}

/** Message for an undo that finds the target edited after the assistant changed it. */
export const EDITED_AFTER =
  'It was edited after the assistant changed it: undo it by hand or revert your edit';
