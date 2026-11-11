import { Injectable } from '@nestjs/common';
import { CurrentUserService } from '@common/services/current-user.service';
import { AccountsService } from '@modules/accounts/accounts.service';
import { TransactionsService } from '@modules/expenses/transactions.service';
import { PrismaService } from '@modules/prisma/prisma.service';
import {
  balanceEffects,
  type AnchorMap,
  type Effects,
  type MovementShape,
} from '../lib/balance-effect';
import {
  ProposalRejectedError,
  type AccountPreview,
  type FieldChange,
  type ProposalPreview,
} from './handler.types';

/**
 * Read-only helpers the handlers share: balances before and after, the effect
 * of a movement on its accounts, and field-by-field diffs.
 */
@Injectable()
export class PreviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly currentUser: CurrentUserService,
    private readonly accounts: AccountsService,
    private readonly transactions: TransactionsService,
  ) {}

  async anchors(ids: string[]): Promise<AnchorMap> {
    const rows = await this.prisma.account.findMany({
      where: { id: { in: ids } },
      select: { id: true, initialBalanceDate: true },
    });
    return new Map(rows.map((row) => [row.id, row.initialBalanceDate]));
  }

  /** What a movement (not yet created) would do to the balances. */
  async effectsOf(shape: MovementShape): Promise<Effects> {
    const ids = [shape.accountId, shape.toAccountId].filter(
      (id): id is string => id !== null,
    );
    return balanceEffects(shape, await this.anchors(ids));
  }

  /** What an existing transaction does to the balances (for the apply check). */
  async effectsOfTransaction(id: string): Promise<Effects> {
    const row = await this.transactions.findOne(id);
    return this.effectsOf({
      type: row.type,
      amount: row.amount,
      accountId: row.accountId,
      toAccountId: row.toAccountId,
      transactionDate: new Date(row.transactionDate),
    });
  }

  /** Each account in `ids` (or touched by `effects`) with its balance now and after. */
  async accountsPreview(
    effects: Effects,
    ids: string[] = [],
  ): Promise<AccountPreview[]> {
    const userId = await this.currentUser.getUserId();
    const all = [...new Set([...ids, ...Object.keys(effects)])];
    if (all.length === 0) return [];
    const accounts = await this.prisma.account.findMany({
      where: { id: { in: all }, userId },
    });
    for (const id of all) {
      if (!accounts.some((account) => account.id === id)) {
        throw new ProposalRejectedError(`Account ${id} not found`);
      }
    }
    const previews: AccountPreview[] = [];
    for (const account of accounts) {
      const balance = (
        await this.accounts.computeCurrentBalance(account)
      ).toNumber();
      const delta = (effects[account.id] ?? 0) / 100;
      previews.push({
        id: account.id,
        name: account.name,
        type: account.type,
        balanceBefore: balance,
        balanceAfter: Math.round((balance + delta) * 100) / 100,
        delta,
        movesBalance: account.id in effects,
      });
    }
    return previews;
  }

  /** Fields whose value changes (`after` only lists what is sent). */
  changes(
    before: Record<string, unknown> | null,
    after: Record<string, unknown>,
  ): FieldChange[] {
    return Object.entries(after)
      .filter(([field, value]) => (before ? before[field] : null) !== value)
      .map(([field, value]) => ({
        field,
        before: before ? (before[field] ?? null) : null,
        after: value,
      }));
  }

  /** A preview that moves no balance. */
  plain(partial: Partial<ProposalPreview>): ProposalPreview {
    return {
      accounts: [],
      budgets: [],
      accountIds: [],
      days: [],
      warnings: [],
      ...partial,
    };
  }
}
