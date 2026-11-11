import {
  BadRequestException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AccountType,
  Category,
  InstallmentPlanKind,
  Prisma,
  TransactionType,
} from '@prisma/client';
import { CurrentUserService } from '@common/services/current-user.service';
import { parseCalendarDate } from '@modules/accounts/lib/credit-card';
import { CreateInstallmentPlanDto } from '@modules/installment-plans/dto/create-installment-plan.dto';
import { InstallmentPlansService } from '@modules/installment-plans/installment-plans.service';
import type { IInstallmentPlanDetail } from '@modules/installment-plans/interfaces/installment-plan-response.interface';
import {
  financialNoon,
  installmentAmount,
} from '@modules/installment-plans/lib/installment-schedule';
import { PrismaService } from '@modules/prisma/prisma.service';
import { ToolInputError } from '../../tools/read-tools.service';
import {
  bool,
  compact,
  nullable,
  num,
  oneOf,
  str,
  strictTool,
  type ToolInput,
} from '../../tools/tool-input';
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

const KINDS = Object.values(InstallmentPlanKind);
const CATEGORIES = Object.values(Category);

export const INSTALLMENT_TOOLS = [
  strictTool(
    'propose_installment_plan',
    'Propose an installment plan on a credit card (it needs statement and due days). PURCHASE = a new purchase in installments (it raises the card debt by the full amount; it is not an expense); LEGACY = a purchase made before the app knew it (billedBeforeTracking = installments already billed, "va en la 9/24" → 8); REFINANCE = an extension of the card debt. The installment is principal / N; the backend computes the schedule.',
    {
      accountId: { type: 'string' },
      kind: { type: 'string', enum: KINDS },
      description: { type: 'string' },
      category: nullable('string', { enum: [...CATEGORIES, null] }),
      principal: { type: 'number' },
      installmentCount: { type: 'integer', description: '2-48' },
      monthlyRate: nullable('number', {
        description: '% per month; null = the card rate',
      }),
      startDate: { type: 'string', description: 'YYYY-MM-DD of the purchase' },
      firstStatementDate: nullable('string', {
        description: 'YYYY-MM-DD; null = the next cut after startDate',
      }),
      billedBeforeTracking: nullable('integer'),
      recognizeInstallments: nullable('boolean', {
        description: 'Count each installment as an expense (default true)',
      }),
    },
  ),
  strictTool(
    'propose_register_installment',
    'Propose registering one billed installment of a plan as an expense (on its payment date, with the category of the purchase, without an account). Find plan and number with get_installment_plans or get_period_summary.',
    { planId: { type: 'string' }, number: { type: 'integer' } },
  ),
];

/** Installment plans (B.2): create one, register an installment. */
@Injectable()
export class InstallmentProposalsService implements ProposalHandler {
  readonly kinds = ['CREATE_INSTALLMENT_PLAN', 'REGISTER_INSTALLMENT'] as const;

  constructor(
    private readonly prisma: PrismaService,
    private readonly currentUser: CurrentUserService,
    private readonly plans: InstallmentPlansService,
    private readonly preview: PreviewService,
  ) {}

  async prepareFromTool(
    name: string,
    input: ToolInput,
  ): Promise<PreparedProposal> {
    if (name === 'propose_installment_plan') return this.prepareCreate(input);
    if (name === 'propose_register_installment')
      return this.prepareRegister(input);
    throw new ToolInputError(`Unknown tool ${name}`);
  }

  private async prepareCreate(input: ToolInput): Promise<PreparedProposal> {
    const body = compact({
      accountId: str(input, 'accountId'),
      kind: oneOf(input, 'kind', KINDS),
      description: str(input, 'description'),
      category: oneOf(input, 'category', CATEGORIES, false),
      principal: num(input, 'principal'),
      installmentCount: num(input, 'installmentCount'),
      monthlyRate: num(input, 'monthlyRate', false),
      startDate: str(input, 'startDate'),
      firstStatementDate: str(input, 'firstStatementDate', false),
      billedBeforeTracking: num(input, 'billedBeforeTracking', false),
      recognizeInstallments: bool(input, 'recognizeInstallments'),
    });
    validateBody(CreateInstallmentPlanDto, body);
    const userId = await this.currentUser.getUserId();
    const card = await this.prisma.account.findFirst({
      where: { id: body['accountId'] as string, userId },
    });
    if (!card || card.type !== AccountType.CREDIT_CARD) {
      throw new ProposalRejectedError(
        'accountId must be one of your credit cards',
      );
    }
    if (card.statementDay === null || card.paymentDueDay === null) {
      throw new ProposalRejectedError(
        'This card has no statement or due day: set them first (propose_update_account)',
      );
    }
    const start = parseCalendarDate(body['startDate'] as string);
    if (!start) throw new ProposalRejectedError('startDate must be YYYY-MM-DD');

    const principal = body['principal'] as number;
    const count = body['installmentCount'] as number;
    const isPurchase = body['kind'] === InstallmentPlanKind.PURCHASE;
    const effects = isPurchase
      ? await this.preview.effectsOf({
          type: TransactionType.FINANCED_PURCHASE,
          amount: principal,
          accountId: card.id,
          toAccountId: null,
          transactionDate: financialNoon(start),
        })
      : {};
    const each = installmentAmount(
      new Prisma.Decimal(principal),
      count,
    ).toNumber();
    return {
      kind: 'CREATE_INSTALLMENT_PLAN',
      payload: body,
      preview: this.preview.plain({
        accounts: await this.preview.accountsPreview(effects, [card.id]),
        accountIds: [card.id],
        days: [body['startDate'] as string],
        changes: this.preview.changes(null, {
          ...body,
          installmentAmount: each,
        }),
        summary: `${String(body['description'])}: ${count} cuotas de capital de ${each} en ${card.name}`,
        warnings: isPurchase
          ? [
              'A PURCHASE raises the card debt by the full amount; each installment counts as an expense on its payment date.',
            ]
          : [
              'A LEGACY or REFINANCE plan does not move the card balance: its debt is already in the statement.',
            ],
      }),
      before: null,
      targetId: null,
      targetUpdatedAt: null,
    };
  }

  private async prepareRegister(input: ToolInput): Promise<PreparedProposal> {
    const planId = str(input, 'planId') as string;
    const number = num(input, 'number') as number;
    let plan: IInstallmentPlanDetail;
    try {
      plan = await this.plans.findOne(planId);
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw new ProposalRejectedError(`Installment plan ${planId} not found`);
      }
      throw error;
    }
    const installment = plan.schedule.find((item) => item.number === number);
    if (!installment) {
      throw new ProposalRejectedError(`The plan has no installment ${number}`);
    }
    if (installment.state !== 'PENDING') {
      throw new ProposalRejectedError(
        `Installment ${number} is ${installment.state}: only billed, unregistered installments (PENDING) can be registered`,
      );
    }
    return {
      kind: 'REGISTER_INSTALLMENT',
      payload: { planId, number },
      preview: this.preview.plain({
        days: [installment.dueDate],
        changes: [
          {
            field: `installment ${number}/${plan.installmentCount}`,
            before: 'PENDING',
            after: 'RECOGNIZED',
          },
        ],
        summary: `Registrar la cuota ${number}/${plan.installmentCount} de ${plan.description}: ${installment.principal} como gasto el ${installment.dueDate}`,
        warnings: [
          'It is an expense without an account: it counts in the period and its budget, not in a balance.',
        ],
      }),
      before: null,
      targetId: planId,
      targetUpdatedAt: null,
    };
  }

  async apply(proposal: StoredProposal): Promise<AppliedProposal> {
    const payload = proposal.payload as Record<string, unknown>;
    if (proposal.kind === 'CREATE_INSTALLMENT_PLAN') {
      const created = await this.plans.create(
        validateBody(CreateInstallmentPlanDto, payload),
      );
      return {
        targetId: created.id,
        targetUpdatedAt: new Date(created.updatedAt),
        inverse: { op: 'DELETE_PLAN', id: created.id },
        effects: created.financedPurchaseTransactionId
          ? await this.preview.effectsOfTransaction(
              created.financedPurchaseTransactionId,
            )
          : {},
      };
    }
    if (proposal.kind === 'REGISTER_INSTALLMENT') {
      const planId = payload['planId'] as string;
      const number = payload['number'] as number;
      const plan = await this.plans.recognize(planId, number);
      return {
        targetId: planId,
        targetUpdatedAt: new Date(plan.updatedAt),
        inverse: { op: 'UNRECOGNIZE', id: planId, number },
        effects: {},
      };
    }
    throw new BadRequestException(`Unknown proposal kind ${proposal.kind}`);
  }

  async revert(proposal: StoredProposal): Promise<RevertResult> {
    const inverse = proposal.inverse as {
      op?: string;
      id?: string;
      number?: number;
    } | null;
    if (!inverse?.id) return { ok: false, conflict: 'No stored inverse' };
    try {
      if (inverse.op === 'DELETE_PLAN') {
        await this.plans.remove(inverse.id);
      } else {
        await this.plans.unrecognize(inverse.id, inverse.number as number);
      }
      return { ok: true, targetId: inverse.id, targetUpdatedAt: null };
    } catch (error) {
      if (error instanceof NotFoundException) {
        return { ok: true, targetId: inverse.id, targetUpdatedAt: null };
      }
      // e.g. a plan with installments registered since cannot be deleted (400).
      if (error instanceof HttpException)
        return { ok: false, conflict: error.message };
      throw error;
    }
  }

  /** Nothing to compare: the service itself refuses an installment already registered. */
  currentVersion(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
}
