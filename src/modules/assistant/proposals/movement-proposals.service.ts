import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Category, Prisma, TransactionType } from '@prisma/client';
import { toFinancialCalendarDate } from '@common/utils/period.util';
import { CurrentUserService } from '@common/services/current-user.service';
import { AccountsService } from '@modules/accounts/accounts.service';
import {
  formatCalendarDate,
  parseCalendarDate,
} from '@modules/accounts/lib/credit-card';
import { CreateTransactionDto } from '@modules/expenses/dto/create-transaction.dto';
import { UpdateTransactionDto } from '@modules/expenses/dto/update-transaction.dto';
import { INSTALLMENT_MOVEMENT_TYPES } from '@modules/expenses/installment-movement-types';
import type { ITransactionResponse } from '@modules/expenses/interfaces/transaction-response.interface';
import { LOAN_MOVEMENT_TYPES } from '@modules/expenses/loan-movement-types';
import { TransactionsService } from '@modules/expenses/transactions.service';
import { financialNoon } from '@modules/installment-plans/lib/installment-schedule';
import { PrismaService } from '@modules/prisma/prisma.service';
import {
  BUDGET_SPENT_TYPES,
  changeEffects,
  toCents,
  type AnchorMap,
  type Effects,
  type MovementShape,
} from './lib/balance-effect';
import { validateBody } from './lib/dto-validation';
import type { MovementKind } from './lib/scope';

/** A movement as the proposals see it. Dates are ISO strings so it fits in JSON. */
export interface MovementSnapshot {
  id: string;
  type: TransactionType;
  amount: number;
  category: Category;
  description: string | null;
  accountId: string | null;
  toAccountId: string | null;
  recurringExpenseId: string | null;
  tags: string[];
  transactionDate: string;
  updatedAt: string;
}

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

/** The effect of a proposal, computed by code (B.5). */
export interface ProposalPreview {
  accounts: AccountPreview[];
  budgets: BudgetPreview[];
  /** Ids of every account the proposal touches (for the balance check). */
  accountIds: string[];
  /** Day(s) of the movement(s), `YYYY-MM-DD` Bogotá. */
  days: string[];
  warnings: string[];
}

export interface PreparedProposal {
  kind: MovementKind;
  /** What the service receives (create) or `{ targetId, changes }` (update) / `{ targetId }` (delete). */
  payload: Record<string, unknown>;
  preview: ProposalPreview;
  before: MovementSnapshot | null;
  targetId: string | null;
  targetUpdatedAt: Date | null;
}

export interface AppliedProposal {
  targetId: string;
  targetUpdatedAt: Date;
  inverse: Record<string, unknown>;
  /** Signed cents per account, from the real results (not the preview). */
  effects: Effects;
}

export type RevertResult =
  | { ok: true; targetId: string | null; targetUpdatedAt: Date | null }
  | { ok: false; conflict: string };

/** What the model may ask to change on an existing movement. `null`/absent = leave as is. */
export interface MovementChanges {
  amount?: number | null;
  category?: Category | null;
  description?: string | null;
  transactionDate?: string | null;
  accountId?: string | null;
  toAccountId?: string | null;
  recurringExpenseId?: string | null;
  unlinkRecurringExpense?: boolean | null;
  tags?: string[] | null;
}

/** Why a proposal cannot be made (shown to the model as a tool error). */
export class ProposalRejectedError extends Error {}

const MOVEMENT_TYPES_ALLOWED: TransactionType[] = [
  TransactionType.EXPENSE,
  TransactionType.INCOME,
  TransactionType.SAVING,
  TransactionType.DEBT_PAYMENT,
];

const SNAPSHOT_FIELDS = [
  'amount',
  'type',
  'category',
  'description',
  'accountId',
  'toAccountId',
  'recurringExpenseId',
  'tags',
  'transactionDate',
] as const;

/** `YYYY-MM-DD` → noon in Bogotá as ISO; `null` → now. An ISO instant passes through. */
export function toMovementDate(value: string | null | undefined): string {
  if (!value) return new Date().toISOString();
  const day = parseCalendarDate(value);
  if (day) return financialNoon(day).toISOString();
  if (!Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
  throw new ProposalRejectedError('transactionDate must be YYYY-MM-DD');
}

const dayOf = (iso: string) =>
  formatCalendarDate(toFinancialCalendarDate(new Date(iso)));

function snapshotOf(row: ITransactionResponse): MovementSnapshot {
  return {
    id: row.id,
    type: row.type,
    amount: row.amount,
    category: row.category,
    description: row.description,
    accountId: row.accountId,
    toAccountId: row.toAccountId,
    recurringExpenseId: row.recurringExpenseId,
    tags: row.tags,
    transactionDate: row.transactionDate,
    updatedAt: row.updatedAt,
  };
}

const shapeOf = (m: {
  type: TransactionType;
  amount: number;
  accountId: string | null;
  toAccountId: string | null;
  transactionDate: string;
}): MovementShape => ({
  type: m.type,
  amount: m.amount,
  accountId: m.accountId,
  toAccountId: m.toAccountId,
  transactionDate: new Date(m.transactionDate),
});

/** Removes `null`/`undefined` so the DTO sees "not sent". */
function compact(body: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(body).filter(([, v]) => v !== null && v !== undefined),
  );
}

/**
 * The four movement proposals: create, transfer (also card payments), update
 * and delete. `prepare*` validates with the same DTOs as the API and computes
 * the preview without writing anything; `apply` and `revert` call the existing
 * `TransactionsService`, so every business rule (periods, ledger cascade,
 * budgets, TRANSFER shape, locked loan/installment rows) still applies.
 */
@Injectable()
export class MovementProposalsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly currentUser: CurrentUserService,
    private readonly accounts: AccountsService,
    private readonly transactions: TransactionsService,
  ) {}

  // ─── Prepare (no writes) ─────────────────────────────────────────────

  async prepareCreate(input: {
    type: TransactionType;
    amount: number;
    category: Category | null;
    description: string | null;
    accountId: string | null;
    transactionDate: string | null;
    recurringExpenseId: string | null;
    tags: string[] | null;
  }): Promise<PreparedProposal> {
    if (!MOVEMENT_TYPES_ALLOWED.includes(input.type)) {
      throw new ProposalRejectedError(
        `type must be one of ${MOVEMENT_TYPES_ALLOWED.join(', ')} (transfers have their own tool; loans and installments go through /loans and /installment-plans)`,
      );
    }
    if (!input.category) {
      throw new ProposalRejectedError('category is required');
    }
    const body = compact({
      type: input.type,
      amount: input.amount,
      category: input.category,
      description: input.description,
      accountId: input.accountId,
      recurringExpenseId: input.recurringExpenseId,
      tags: input.tags,
      transactionDate: toMovementDate(input.transactionDate),
    });
    validateBody(CreateTransactionDto, body);
    const after = shapeOf({
      type: input.type,
      amount: input.amount,
      accountId: input.accountId,
      toAccountId: null,
      transactionDate: body['transactionDate'] as string,
    });
    const preview = await this.preview(null, after, null, input.category);
    return {
      kind: 'CREATE_TRANSACTION',
      payload: body,
      preview,
      before: null,
      targetId: null,
      targetUpdatedAt: null,
    };
  }

  async prepareTransfer(input: {
    fromAccountId: string;
    toAccountId: string;
    amount: number;
    description: string | null;
    transactionDate: string | null;
  }): Promise<PreparedProposal> {
    if (input.fromAccountId === input.toAccountId) {
      throw new ProposalRejectedError(
        'A transfer needs two different accounts',
      );
    }
    const body = compact({
      type: TransactionType.TRANSFER,
      amount: input.amount,
      accountId: input.fromAccountId,
      toAccountId: input.toAccountId,
      description: input.description,
      transactionDate: toMovementDate(input.transactionDate),
    });
    validateBody(CreateTransactionDto, body);
    const after = shapeOf({
      type: TransactionType.TRANSFER,
      amount: input.amount,
      accountId: input.fromAccountId,
      toAccountId: input.toAccountId,
      transactionDate: body['transactionDate'] as string,
    });
    const preview = await this.preview(null, after, null, null);
    return {
      kind: 'CREATE_TRANSFER',
      payload: body,
      preview,
      before: null,
      targetId: null,
      targetUpdatedAt: null,
    };
  }

  async prepareUpdate(
    transactionId: string,
    changes: MovementChanges,
  ): Promise<PreparedProposal> {
    const current = await this.loadEditable(transactionId);
    const isTransfer = current.type === TransactionType.TRANSFER;
    if (
      !isTransfer &&
      changes.toAccountId !== null &&
      changes.toAccountId !== undefined
    ) {
      throw new ProposalRejectedError('toAccountId only applies to transfers');
    }
    const body = compact({
      amount: changes.amount,
      category: isTransfer ? null : changes.category,
      description: changes.description,
      accountId: changes.accountId,
      toAccountId: isTransfer ? changes.toAccountId : null,
      tags: changes.tags,
      transactionDate:
        changes.transactionDate != null
          ? toMovementDate(changes.transactionDate)
          : null,
      recurringExpenseId: changes.unlinkRecurringExpense
        ? null
        : changes.recurringExpenseId,
    });
    // `null` means "unlink" for the service, so it is put back after compacting.
    if (changes.unlinkRecurringExpense) body['recurringExpenseId'] = null;
    if (Object.keys(body).length === 0) {
      throw new ProposalRejectedError('changes has nothing to change');
    }
    validateBody(UpdateTransactionDto, body);

    const after: MovementSnapshot = {
      ...current,
      ...(typeof body['amount'] === 'number' ? { amount: body['amount'] } : {}),
      ...(body['category'] ? { category: body['category'] as Category } : {}),
      ...(typeof body['accountId'] === 'string'
        ? { accountId: body['accountId'] }
        : {}),
      ...(typeof body['toAccountId'] === 'string'
        ? { toAccountId: body['toAccountId'] }
        : {}),
      ...(typeof body['transactionDate'] === 'string'
        ? { transactionDate: body['transactionDate'] }
        : {}),
    };
    if (isTransfer && after.accountId === after.toAccountId) {
      throw new ProposalRejectedError(
        'A transfer needs two different accounts',
      );
    }
    const preview = await this.preview(
      shapeOf(current),
      shapeOf(after),
      current.category,
      after.category,
    );
    return {
      kind: 'UPDATE_TRANSACTION',
      payload: { targetId: transactionId, changes: body },
      preview,
      before: current,
      targetId: transactionId,
      targetUpdatedAt: new Date(current.updatedAt),
    };
  }

  async prepareDelete(transactionId: string): Promise<PreparedProposal> {
    const current = await this.loadEditable(transactionId);
    const preview = await this.preview(
      shapeOf(current),
      null,
      current.category,
      null,
    );
    return {
      kind: 'DELETE_TRANSACTION',
      payload: { targetId: transactionId },
      preview,
      before: current,
      targetId: transactionId,
      targetUpdatedAt: new Date(current.updatedAt),
    };
  }

  // ─── Apply / revert (through TransactionsService) ────────────────────

  async apply(proposal: {
    kind: string;
    payload: unknown;
    before: unknown;
    targetId: string | null;
  }): Promise<AppliedProposal> {
    const payload = proposal.payload as Record<string, unknown>;
    switch (proposal.kind) {
      case 'CREATE_TRANSACTION':
      case 'CREATE_TRANSFER': {
        const dto = validateBody(CreateTransactionDto, payload);
        const created = await this.freshRead(
          (await this.transactions.create(dto)).id,
        );
        return {
          targetId: created.id,
          targetUpdatedAt: new Date(created.updatedAt),
          inverse: { op: 'REMOVE', id: created.id },
          effects: await this.effectsOf(null, snapshotOf(created)),
        };
      }
      case 'UPDATE_TRANSACTION': {
        const before = proposal.before as MovementSnapshot;
        const dto = validateBody(
          UpdateTransactionDto,
          payload['changes'] as Record<string, unknown>,
        );
        // `null` (unlink) is dropped by the DTO instance; keep it for the service.
        const changes = payload['changes'] as Record<string, unknown>;
        if (changes['recurringExpenseId'] === null) {
          dto.recurringExpenseId = null;
        }
        const updated = await this.freshRead(
          (await this.transactions.update(before.id, dto)).id,
        );
        const restore = Object.fromEntries(
          SNAPSHOT_FIELDS.filter((f) => f !== 'type').map((f) => [
            f,
            before[f],
          ]),
        );
        return {
          targetId: updated.id,
          targetUpdatedAt: new Date(updated.updatedAt),
          inverse: { op: 'RESTORE', id: updated.id, fields: restore },
          effects: await this.effectsOf(before, snapshotOf(updated)),
        };
      }
      case 'DELETE_TRANSACTION': {
        const before = proposal.before as MovementSnapshot;
        await this.transactions.remove(before.id);
        return {
          targetId: before.id,
          targetUpdatedAt: new Date(before.updatedAt),
          inverse: { op: 'RECREATE', snapshot: before },
          effects: await this.effectsOf(before, null),
        };
      }
      default:
        throw new BadRequestException(`Unknown proposal kind ${proposal.kind}`);
    }
  }

  /** Undoes an applied proposal, unless the movement changed after it. */
  async revert(proposal: {
    targetId: string | null;
    targetUpdatedAt: Date | null;
    inverse: unknown;
  }): Promise<RevertResult> {
    const inverse = proposal.inverse as Record<string, unknown> | null;
    if (!inverse || typeof inverse['op'] !== 'string') {
      return { ok: false, conflict: 'This proposal has no stored inverse' };
    }
    const op = inverse['op'];

    if (op === 'RECREATE') {
      const snapshot = inverse['snapshot'] as MovementSnapshot;
      const dto = validateBody(
        CreateTransactionDto,
        compact({
          type: snapshot.type,
          amount: snapshot.amount,
          category: snapshot.category,
          description: snapshot.description,
          accountId: snapshot.accountId,
          toAccountId: snapshot.toAccountId,
          recurringExpenseId: snapshot.recurringExpenseId,
          tags: snapshot.tags,
          transactionDate: snapshot.transactionDate,
        }),
      );
      try {
        const created = await this.freshRead(
          (await this.transactions.create(dto)).id,
        );
        return {
          ok: true,
          targetId: created.id,
          targetUpdatedAt: new Date(created.updatedAt),
        };
      } catch (error) {
        return { ok: false, conflict: this.messageOf(error) };
      }
    }

    const id = inverse['id'] as string;
    let current: ITransactionResponse;
    try {
      current = await this.transactions.findOne(id);
    } catch (error) {
      if (error instanceof NotFoundException) {
        // Already gone (like a 404 in scripts/catchup rollback): nothing to undo.
        return { ok: true, targetId: proposal.targetId, targetUpdatedAt: null };
      }
      throw error;
    }
    if (
      !proposal.targetUpdatedAt ||
      new Date(current.updatedAt).getTime() !==
        proposal.targetUpdatedAt.getTime()
    ) {
      return {
        ok: false,
        conflict:
          'The movement was edited after the assistant changed it: undo it by hand or revert your edit',
      };
    }
    try {
      if (op === 'REMOVE') {
        await this.transactions.remove(id);
        return { ok: true, targetId: id, targetUpdatedAt: null };
      }
      const fields = inverse['fields'] as Record<string, unknown>;
      // Not validated through the DTO: these are the values the movement had.
      await this.transactions.update(id, fields);
      const restored = await this.freshRead(id);
      return {
        ok: true,
        targetId: id,
        targetUpdatedAt: new Date(restored.updatedAt),
      };
    } catch (error) {
      return { ok: false, conflict: this.messageOf(error) };
    }
  }

  // ─── Helpers ─────────────────────────────────────────────────────────

  /**
   * The movement as it is stored now. `create` and `update` answer with the
   * row from before the period was assigned, so its `updatedAt` is already
   * stale; the optimistic check on undo needs the real one.
   */
  private freshRead(id: string): Promise<ITransactionResponse> {
    return this.transactions.findOne(id);
  }

  private messageOf(error: unknown): string {
    return error instanceof Error ? error.message : 'Unexpected error';
  }

  /** The movement, if the assistant may touch it (not a loan or installment row). */
  private async loadEditable(id: string): Promise<MovementSnapshot> {
    let row: ITransactionResponse;
    try {
      row = await this.transactions.findOne(id);
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw new ProposalRejectedError(`Transaction ${id} not found`);
      }
      throw error;
    }
    if (row.loanId !== null || LOAN_MOVEMENT_TYPES.includes(row.type)) {
      throw new ProposalRejectedError(
        'Loan movements are managed from /loans, not from here',
      );
    }
    if (
      row.installmentPlanId !== null ||
      INSTALLMENT_MOVEMENT_TYPES.includes(row.type)
    ) {
      throw new ProposalRejectedError(
        'Installment purchases and installments are managed from /installment-plans',
      );
    }
    return snapshotOf(row);
  }

  private async anchorsFor(accountIds: string[]): Promise<AnchorMap> {
    const rows = await this.prisma.account.findMany({
      where: { id: { in: accountIds } },
      select: { id: true, initialBalanceDate: true },
    });
    return new Map(rows.map((row) => [row.id, row.initialBalanceDate]));
  }

  private async effectsOf(
    before: MovementSnapshot | null,
    after: MovementSnapshot | null,
  ): Promise<Effects> {
    const ids = [before, after].flatMap((m) =>
      m ? [m.accountId, m.toAccountId] : [],
    );
    const anchors = await this.anchorsFor(
      [...new Set(ids)].filter((id): id is string => id !== null),
    );
    return changeEffects(
      before ? shapeOf(before) : null,
      after ? shapeOf(after) : null,
      anchors,
    );
  }

  /** Balance and budget effect of going from `before` to `after` (read-only). */
  private async preview(
    before: MovementShape | null,
    after: MovementShape | null,
    categoryBefore: Category | null,
    categoryAfter: Category | null,
  ): Promise<ProposalPreview> {
    const userId = await this.currentUser.getUserId();
    const ids = [
      ...new Set(
        [before, after]
          .flatMap((m) => (m ? [m.accountId, m.toAccountId] : []))
          .filter((id): id is string => id !== null),
      ),
    ];
    const accounts = await this.prisma.account.findMany({
      where: { id: { in: ids }, userId },
    });
    for (const id of ids) {
      if (!accounts.some((account) => account.id === id)) {
        throw new ProposalRejectedError(`Account ${id} not found`);
      }
    }
    const anchors: AnchorMap = new Map(
      accounts.map((a) => [a.id, a.initialBalanceDate]),
    );
    const effects = changeEffects(before, after, anchors);
    const accountPreviews: AccountPreview[] = [];
    for (const account of accounts) {
      const balance = (
        await this.accounts.computeCurrentBalance(account)
      ).toNumber();
      const delta = (effects[account.id] ?? 0) / 100;
      accountPreviews.push({
        id: account.id,
        name: account.name,
        type: account.type,
        balanceBefore: balance,
        balanceAfter: Math.round((balance + delta) * 100) / 100,
        delta,
        movesBalance: account.id in effects,
      });
    }

    const warnings: string[] = [];
    if (accountPreviews.some((a) => !a.movesBalance)) {
      warnings.push(
        'Part of this movement is dated before the anchor of an account: it counts in the ledger and budgets, but it does not move that account balance.',
      );
    }
    const moved = [before, after].flatMap((m) => (m ? [m] : []));
    if (moved.some((m) => m.accountId === null)) {
      warnings.push('A movement without an account moves no balance.');
    }

    const budgets = await this.budgetPreview(
      userId,
      before,
      after,
      categoryBefore,
      categoryAfter,
    );
    const days = [
      ...new Set(moved.map((m) => dayOf(m.transactionDate.toISOString()))),
    ];
    return {
      accounts: accountPreviews,
      budgets,
      accountIds: ids,
      days,
      warnings,
    };
  }

  private async budgetPreview(
    userId: string,
    before: MovementShape | null,
    after: MovementShape | null,
    categoryBefore: Category | null,
    categoryAfter: Category | null,
  ): Promise<BudgetPreview[]> {
    // spent delta per (period, category)
    const deltas = new Map<
      string,
      { periodId: string; label: string; category: Category; cents: number }
    >();
    const add = async (
      shape: MovementShape | null,
      category: Category | null,
      sign: 1 | -1,
    ) => {
      if (!shape || !category || !BUDGET_SPENT_TYPES.includes(shape.type))
        return;
      const period = await this.prisma.financialPeriod.findFirst({
        where: {
          userId,
          startDate: { lte: shape.transactionDate },
          OR: [{ endDate: null }, { endDate: { gt: shape.transactionDate } }],
        },
        orderBy: { startDate: 'desc' },
      });
      if (!period) return;
      const key = `${period.id}|${category}`;
      const entry = deltas.get(key) ?? {
        periodId: period.id,
        label: period.label,
        category,
        cents: 0,
      };
      entry.cents += sign * toCents(shape.amount);
      deltas.set(key, entry);
    };
    await add(before, categoryBefore, -1);
    await add(after, categoryAfter, 1);

    const previews: BudgetPreview[] = [];
    for (const entry of deltas.values()) {
      if (entry.cents === 0) continue;
      const budget = await this.prisma.budget.findUnique({
        where: {
          userId_periodId_category: {
            userId,
            periodId: entry.periodId,
            category: entry.category,
          },
        },
      });
      if (!budget) continue;
      const spent = budget.spentAmount;
      const spentAfter = spent.plus(new Prisma.Decimal(entry.cents).div(100));
      previews.push({
        periodId: entry.periodId,
        periodLabel: entry.label,
        category: entry.category,
        limit: budget.limitAmount.toNumber(),
        spent: spent.toNumber(),
        spentAfter: spentAfter.toNumber(),
        overLimitAfter: spentAfter.greaterThan(budget.limitAmount),
      });
    }
    return previews;
  }
}
