import {
  BadRequestException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AccountType, type Account } from '@prisma/client';
import { CurrentUserService } from '@common/services/current-user.service';
import { AccountsService } from '@modules/accounts/accounts.service';
import { BalanceAdjustmentsService } from '@modules/accounts/balance-adjustments.service';
import { StatementBalanceDto } from '@modules/accounts/dto/statement-balance.dto';
import { PrismaService } from '@modules/prisma/prisma.service';
import { ToolInputError } from '../../tools/read-tools.service';
import {
  compact,
  nullable,
  num,
  str,
  strictTool,
  type ToolInput,
} from '../../tools/tool-input';
import { toCents } from '../lib/balance-effect';
import { validateBody } from '../lib/dto-validation';
import {
  ProposalRejectedError,
  type AppliedProposal,
  type PreparedProposal,
  type ProposalHandler,
  type RevertResult,
  type StoredProposal,
} from './handler.types';
import { PreviewService } from './preview.service';

export const ANCHOR_TOOLS = [
  strictTool(
    'propose_anchor_account',
    'Propose anchoring an account to the bank: for a credit card, its statement (cutDate, totalDebt and, for a card without a limit yet, creditLimit); for any other account, the bank balance at the end of a day (date, balance). Movements on or before that day stop moving the balance. Use the figures Derek gives or that a statement shows; never compute them.',
    {
      accountId: { type: 'string' },
      cutDate: nullable('string', {
        description: 'Cards: statement cut date, YYYY-MM-DD',
      }),
      totalDebt: nullable('number', {
        description: 'Cards: total debt on the statement (positive)',
      }),
      creditLimit: nullable('number', {
        description: 'Cards: credit limit; needed for a card without one',
      }),
      date: nullable('string', { description: 'Other accounts: YYYY-MM-DD' }),
      balance: nullable('number', {
        description: 'Other accounts: bank balance at the end of that day',
      }),
    },
  ),
];

interface AnchorBefore {
  initialBalance: number;
  initialBalanceDate: string | null;
  creditLimit: number | null;
}

/**
 * Anchors (`POST /accounts/:id/statement-balance`). The inverse is the revert
 * that already exists for every adjustment, which refuses (409) when a newer
 * adjustment is on top: the conflict stops the undo, as B.5 says.
 */
@Injectable()
export class AnchorProposalsService implements ProposalHandler {
  readonly kinds = ['ANCHOR_ACCOUNT'] as const;

  constructor(
    private readonly prisma: PrismaService,
    private readonly currentUser: CurrentUserService,
    private readonly accounts: AccountsService,
    private readonly adjustments: BalanceAdjustmentsService,
    private readonly preview: PreviewService,
  ) {}

  async prepareFromTool(
    name: string,
    input: ToolInput,
  ): Promise<PreparedProposal> {
    if (name !== 'propose_anchor_account') {
      throw new ToolInputError(`Unknown tool ${name}`);
    }
    const account = await this.findAccount(str(input, 'accountId') as string);
    const isCard = account.type === AccountType.CREDIT_CARD;
    const body = compact(
      isCard
        ? {
            cutDate: str(input, 'cutDate'),
            totalDebt: num(input, 'totalDebt'),
            creditLimit: num(input, 'creditLimit', false),
          }
        : { date: str(input, 'date'), balance: num(input, 'balance') },
    );
    if (
      isCard &&
      account.creditLimit === null &&
      body['creditLimit'] === undefined
    ) {
      throw new ProposalRejectedError(
        'This card has no credit limit yet: the anchor needs creditLimit too',
      );
    }
    validateBody(StatementBalanceDto, body);
    const day = (isCard ? body['cutDate'] : body['date']) as string;
    const target = isCard
      ? -(body['totalDebt'] as number)
      : (body['balance'] as number);

    // Balance after = the bank figure + what moved after that day (same as the service).
    const current = (
      await this.accounts.computeCurrentBalance(account)
    ).toNumber();
    let atDay: number;
    try {
      atDay = (await this.accounts.balanceAt(account.id, day)).balance;
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw new ProposalRejectedError(error.message);
      }
      throw error;
    }
    const after = Math.round((target + current - atDay) * 100) / 100;
    const before: AnchorBefore = {
      initialBalance: account.initialBalance.toNumber(),
      initialBalanceDate: account.initialBalanceDate?.toISOString() ?? null,
      creditLimit: account.creditLimit?.toNumber() ?? null,
    };
    return {
      kind: 'ANCHOR_ACCOUNT',
      payload: { targetId: account.id, body },
      preview: this.preview.plain({
        accounts: await this.preview.accountsPreview(
          { [account.id]: toCents(after) - toCents(current) },
          [account.id],
        ),
        accountIds: [account.id],
        days: [day],
        changes: this.preview.changes(
          { creditLimit: before.creditLimit },
          compact({ creditLimit: body['creditLimit'] }),
        ),
        summary: `Anclar ${account.name} al ${day}: lo de ese día o antes deja de mover el saldo`,
        warnings: [
          'An anchor never touches movements, ledger or budgets: only the balance of this account.',
        ],
      }),
      before,
      targetId: account.id,
      targetUpdatedAt: account.updatedAt,
    };
  }

  async apply(proposal: StoredProposal): Promise<AppliedProposal> {
    const payload = proposal.payload as {
      targetId: string;
      body: Record<string, unknown>;
    };
    const result = await this.adjustments.anchorToStatement(
      payload.targetId,
      validateBody(StatementBalanceDto, payload.body),
    );
    const account = await this.findAccount(payload.targetId);
    return {
      targetId: payload.targetId,
      targetUpdatedAt: account.updatedAt,
      inverse: {
        op: 'REVERT_ADJUSTMENT',
        accountId: payload.targetId,
        adjustmentId: result.adjustment.id,
      },
      effects: {
        [payload.targetId]:
          toCents(result.adjustment.balanceAfter) -
          toCents(result.adjustment.balanceBefore),
      },
    };
  }

  async revert(proposal: StoredProposal): Promise<RevertResult> {
    const inverse = proposal.inverse as {
      accountId?: string;
      adjustmentId?: string;
    } | null;
    if (!inverse?.accountId || !inverse.adjustmentId) {
      return { ok: false, conflict: 'No stored inverse' };
    }
    try {
      await this.adjustments.revert(inverse.accountId, inverse.adjustmentId);
      const account = await this.findAccount(inverse.accountId);
      return {
        ok: true,
        targetId: account.id,
        targetUpdatedAt: account.updatedAt,
      };
    } catch (error) {
      if (error instanceof NotFoundException) {
        return { ok: true, targetId: inverse.accountId, targetUpdatedAt: null };
      }
      if (error instanceof HttpException) {
        return { ok: false, conflict: error.message };
      }
      throw error;
    }
  }

  async currentVersion(proposal: StoredProposal): Promise<Date | null> {
    try {
      return (await this.findAccount(proposal.targetId as string)).updatedAt;
    } catch (error) {
      if (error instanceof ProposalRejectedError) return null;
      throw error;
    }
  }

  private async findAccount(id: string): Promise<Account> {
    const userId = await this.currentUser.getUserId();
    const account = await this.prisma.account.findFirst({
      where: { id, userId },
    });
    if (!account) throw new ProposalRejectedError(`Account ${id} not found`);
    return account;
  }
}
