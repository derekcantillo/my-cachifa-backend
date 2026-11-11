import {
  BadRequestException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { TransactionType } from '@prisma/client';
import { CurrentUserService } from '@common/services/current-user.service';
import { CreateLoanRepaymentDto } from '@modules/loans/dto/create-loan-repayment.dto';
import { LoansService } from '@modules/loans/loans.service';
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
import { validateBody } from '../lib/dto-validation';
import { toMovementDate } from '../movement-proposals.service';
import {
  ProposalRejectedError,
  type AppliedProposal,
  type PreparedProposal,
  type ProposalHandler,
  type RevertResult,
  type StoredProposal,
} from './handler.types';
import { PreviewService } from './preview.service';

export const LOAN_TOOLS = [
  strictTool(
    'propose_loan_repayment',
    'Propose registering a repayment of money Derek lent (find the loan with get_loans). It is not income: it goes through the loan and enters the loan account. Use it when a person pays back, never propose_create_transaction with INCOME.',
    {
      loanId: { type: 'string' },
      amount: { type: 'number' },
      paidAt: nullable('string', { description: 'YYYY-MM-DD; null = today' }),
      note: nullable('string'),
    },
  ),
];

/** Loan repayments (B.2): `POST /loans/:id/repayments`, undone with its DELETE. */
@Injectable()
export class LoanProposalsService implements ProposalHandler {
  readonly kinds = ['CREATE_LOAN_REPAYMENT'] as const;

  constructor(
    private readonly prisma: PrismaService,
    private readonly currentUser: CurrentUserService,
    private readonly loans: LoansService,
    private readonly preview: PreviewService,
  ) {}

  async prepareFromTool(
    name: string,
    input: ToolInput,
  ): Promise<PreparedProposal> {
    if (name !== 'propose_loan_repayment') {
      throw new ToolInputError(`Unknown tool ${name}`);
    }
    const userId = await this.currentUser.getUserId();
    const loanId = str(input, 'loanId') as string;
    const loan = await this.prisma.loan.findFirst({
      where: { id: loanId, userId },
    });
    if (!loan) throw new ProposalRejectedError(`Loan ${loanId} not found`);
    const body = compact({
      amount: num(input, 'amount'),
      paidAt: toMovementDate(str(input, 'paidAt', false)),
      note: str(input, 'note', false),
    });
    validateBody(CreateLoanRepaymentDto, body);
    const amount = body['amount'] as number;
    const remaining = loan.amount.minus(loan.amountRepaid).toNumber();
    if (amount > remaining) {
      throw new ProposalRejectedError(
        `The loan has ${remaining} left to repay: the repayment cannot be larger`,
      );
    }
    const paidAt = new Date(body['paidAt'] as string);
    if (paidAt < loan.loanDate) {
      throw new ProposalRejectedError('paidAt cannot be before the loan date');
    }
    const effects = await this.preview.effectsOf({
      type: TransactionType.LOAN_REPAYMENT,
      amount,
      accountId: loan.accountId,
      toAccountId: null,
      transactionDate: paidAt,
    });
    return {
      kind: 'CREATE_LOAN_REPAYMENT',
      payload: { loanId, body },
      preview: this.preview.plain({
        accounts: await this.preview.accountsPreview(
          effects,
          loan.accountId ? [loan.accountId] : [],
        ),
        accountIds: loan.accountId ? [loan.accountId] : [],
        days: [body['paidAt'] as string],
        changes: [
          {
            field: 'remainingAmount',
            before: remaining,
            after: remaining - amount,
          },
        ],
        summary: `Abono de ${loan.borrowerName}`,
        warnings: loan.accountId
          ? []
          : ['The loan has no account: the repayment moves no balance.'],
      }),
      before: null,
      targetId: loanId,
      targetUpdatedAt: null,
    };
  }

  async apply(proposal: StoredProposal): Promise<AppliedProposal> {
    if (proposal.kind !== 'CREATE_LOAN_REPAYMENT') {
      throw new BadRequestException(`Unknown proposal kind ${proposal.kind}`);
    }
    const { loanId, body } = proposal.payload as {
      loanId: string;
      body: Record<string, unknown>;
    };
    const before = await this.prisma.loanRepayment.findMany({
      where: { loanId },
      select: { id: true },
    });
    const loan = await this.loans.addRepayment(
      loanId,
      validateBody(CreateLoanRepaymentDto, body),
    );
    const known = new Set(before.map((r) => r.id));
    const repayment = loan.repayments.find((r) => !known.has(r.id));
    if (!repayment) throw new Error('The new repayment was not found');
    const movement = await this.prisma.transaction.findFirst({
      where: { loanRepaymentId: repayment.id },
      select: { id: true },
    });
    return {
      targetId: repayment.id,
      targetUpdatedAt: new Date(loan.updatedAt),
      inverse: { op: 'REMOVE_REPAYMENT', loanId, repaymentId: repayment.id },
      effects: movement
        ? await this.preview.effectsOfTransaction(movement.id)
        : {},
    };
  }

  async revert(proposal: StoredProposal): Promise<RevertResult> {
    const inverse = proposal.inverse as {
      loanId?: string;
      repaymentId?: string;
    } | null;
    if (!inverse?.loanId || !inverse.repaymentId) {
      return { ok: false, conflict: 'No stored inverse' };
    }
    try {
      await this.loans.removeRepayment(inverse.loanId, inverse.repaymentId);
      return { ok: true, targetId: inverse.repaymentId, targetUpdatedAt: null };
    } catch (error) {
      if (error instanceof NotFoundException) {
        return {
          ok: true,
          targetId: inverse.repaymentId,
          targetUpdatedAt: null,
        };
      }
      if (error instanceof HttpException)
        return { ok: false, conflict: error.message };
      throw error;
    }
  }

  currentVersion(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
}
