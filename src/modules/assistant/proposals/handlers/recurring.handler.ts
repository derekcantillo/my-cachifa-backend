import {
  BadRequestException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Category, type RecurringExpense } from '@prisma/client';
import { CurrentUserService } from '@common/services/current-user.service';
import { PrismaService } from '@modules/prisma/prisma.service';
import { CreateRecurringExpenseDto } from '@modules/recurring-expenses/dto/create-recurring-expense.dto';
import { UpdateRecurringExpenseDto } from '@modules/recurring-expenses/dto/update-recurring-expense.dto';
import { RecurringExpensesService } from '@modules/recurring-expenses/recurring-expenses.service';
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
  EDITED_AFTER,
  ProposalRejectedError,
  type AppliedProposal,
  type PreparedProposal,
  type ProposalHandler,
  type RevertResult,
  type StoredProposal,
} from './handler.types';
import { PreviewService } from './preview.service';

const CATEGORIES = Object.values(Category);

export const RECURRING_TOOLS = [
  strictTool(
    'propose_create_recurring_expense',
    'Propose a new fixed monthly expense (rent, a subscription, a fixed debt payment). It changes the budget base of the period.',
    {
      name: { type: 'string' },
      category: { type: 'string', enum: CATEGORIES },
      estimatedAmount: { type: 'number' },
      isAmountFixed: nullable('boolean'),
      dayOfMonth: { type: 'integer', description: '1-31' },
      active: nullable('boolean'),
    },
  ),
  strictTool(
    'propose_update_recurring_expense',
    'Propose changing a fixed expense (find it with get_recurring_expenses), including turning it off (active: false) or on. null leaves a field as it is.',
    {
      recurringExpenseId: { type: 'string' },
      name: nullable('string'),
      category: nullable('string', { enum: [...CATEGORIES, null] }),
      estimatedAmount: nullable('number'),
      isAmountFixed: nullable('boolean'),
      dayOfMonth: nullable('integer'),
      active: nullable('boolean'),
    },
  ),
];

const SNAPSHOT_FIELDS = [
  'name',
  'category',
  'estimatedAmount',
  'isAmountFixed',
  'dayOfMonth',
  'active',
] as const;

function snapshot(expense: RecurringExpense): Record<string, unknown> {
  return {
    name: expense.name,
    category: expense.category,
    estimatedAmount: expense.estimatedAmount.toNumber(),
    isAmountFixed: expense.isAmountFixed,
    dayOfMonth: expense.dayOfMonth,
    active: expense.active,
  };
}

const sameTime = (a: Date | null, b: Date | null) =>
  !!a && !!b && a.getTime() === b.getTime();

const BUDGET_NOTE =
  'Fixed expenses are part of the budget base: the limits of the open period are recalculated.';

/** Fixed expenses (B.2): create, edit, turn on or off. */
@Injectable()
export class RecurringProposalsService implements ProposalHandler {
  readonly kinds = [
    'CREATE_RECURRING_EXPENSE',
    'UPDATE_RECURRING_EXPENSE',
  ] as const;

  constructor(
    private readonly prisma: PrismaService,
    private readonly currentUser: CurrentUserService,
    private readonly recurring: RecurringExpensesService,
    private readonly preview: PreviewService,
  ) {}

  async prepareFromTool(
    name: string,
    input: ToolInput,
  ): Promise<PreparedProposal> {
    if (name === 'propose_create_recurring_expense') {
      const body = compact({
        name: str(input, 'name'),
        category: oneOf(input, 'category', CATEGORIES),
        estimatedAmount: num(input, 'estimatedAmount'),
        isAmountFixed: bool(input, 'isAmountFixed'),
        dayOfMonth: num(input, 'dayOfMonth'),
        active: bool(input, 'active'),
      });
      validateBody(CreateRecurringExpenseDto, body);
      return {
        kind: 'CREATE_RECURRING_EXPENSE',
        payload: body,
        preview: this.preview.plain({
          changes: this.preview.changes(null, body),
          summary: `Crear el gasto fijo ${String(body['name'])}`,
          warnings: [BUDGET_NOTE],
        }),
        before: null,
        targetId: null,
        targetUpdatedAt: null,
      };
    }
    if (name === 'propose_update_recurring_expense') {
      const expense = await this.find(
        str(input, 'recurringExpenseId') as string,
      );
      const changes = compact({
        name: str(input, 'name', false),
        category: oneOf(input, 'category', CATEGORIES, false),
        estimatedAmount: num(input, 'estimatedAmount', false),
        isAmountFixed: bool(input, 'isAmountFixed'),
        dayOfMonth: num(input, 'dayOfMonth', false),
        active: bool(input, 'active'),
      });
      if (Object.keys(changes).length === 0) {
        throw new ToolInputError('Nothing to change');
      }
      validateBody(UpdateRecurringExpenseDto, changes);
      const before = snapshot(expense);
      return {
        kind: 'UPDATE_RECURRING_EXPENSE',
        payload: { targetId: expense.id, changes },
        preview: this.preview.plain({
          changes: this.preview.changes(before, changes),
          summary:
            changes['active'] === false
              ? `Desactivar el gasto fijo ${expense.name}`
              : changes['active'] === true
                ? `Activar el gasto fijo ${expense.name}`
                : `Cambiar el gasto fijo ${expense.name}`,
          warnings: [BUDGET_NOTE],
        }),
        before,
        targetId: expense.id,
        targetUpdatedAt: expense.updatedAt,
      };
    }
    throw new ToolInputError(`Unknown tool ${name}`);
  }

  async apply(proposal: StoredProposal): Promise<AppliedProposal> {
    const payload = proposal.payload as Record<string, unknown>;
    if (proposal.kind === 'CREATE_RECURRING_EXPENSE') {
      const created = await this.recurring.create(
        validateBody(CreateRecurringExpenseDto, payload),
      );
      return {
        targetId: created.id,
        targetUpdatedAt: new Date(created.updatedAt),
        inverse: { op: 'DELETE_RECURRING_EXPENSE', id: created.id },
        effects: {},
      };
    }
    if (proposal.kind === 'UPDATE_RECURRING_EXPENSE') {
      const id = payload['targetId'] as string;
      const changes = payload['changes'] as Record<string, unknown>;
      const before = proposal.before as Record<string, unknown>;
      await this.recurring.update(
        id,
        validateBody(UpdateRecurringExpenseDto, changes),
      );
      const after = await this.find(id);
      return {
        targetId: id,
        targetUpdatedAt: after.updatedAt,
        inverse: {
          op: 'RESTORE_RECURRING_EXPENSE',
          id,
          fields: Object.fromEntries(
            SNAPSHOT_FIELDS.filter((f) => f in changes).map((f) => [
              f,
              before[f],
            ]),
          ),
        },
        effects: {},
      };
    }
    throw new BadRequestException(`Unknown proposal kind ${proposal.kind}`);
  }

  async revert(proposal: StoredProposal): Promise<RevertResult> {
    const inverse = proposal.inverse as Record<string, unknown> | null;
    const id = inverse?.['id'] as string | undefined;
    if (!inverse || !id) return { ok: false, conflict: 'No stored inverse' };
    try {
      if (inverse['op'] === 'DELETE_RECURRING_EXPENSE') {
        // Deleting it would silently unlink movements Derek linked since.
        const linked = await this.prisma.transaction.count({
          where: { recurringExpenseId: id },
        });
        if (linked > 0) {
          return {
            ok: false,
            conflict: `${linked} movement(s) are linked to this fixed expense: unlink them first`,
          };
        }
        await this.recurring.remove(id);
        return { ok: true, targetId: id, targetUpdatedAt: null };
      }
      const current = await this.find(id);
      if (!sameTime(current.updatedAt, proposal.targetUpdatedAt)) {
        return { ok: false, conflict: EDITED_AFTER };
      }
      await this.recurring.update(
        id,
        inverse['fields'] as UpdateRecurringExpenseDto,
      );
      const restored = await this.find(id);
      return { ok: true, targetId: id, targetUpdatedAt: restored.updatedAt };
    } catch (error) {
      if (
        error instanceof NotFoundException ||
        error instanceof ProposalRejectedError
      ) {
        return { ok: true, targetId: id, targetUpdatedAt: null };
      }
      if (error instanceof HttpException)
        return { ok: false, conflict: error.message };
      throw error;
    }
  }

  async currentVersion(
    proposal: StoredProposal,
  ): Promise<Date | null | undefined> {
    if (proposal.kind !== 'UPDATE_RECURRING_EXPENSE') return undefined;
    try {
      return (await this.find(proposal.targetId as string)).updatedAt;
    } catch (error) {
      if (error instanceof ProposalRejectedError) return null;
      throw error;
    }
  }

  private async find(id: string): Promise<RecurringExpense> {
    const userId = await this.currentUser.getUserId();
    const expense = await this.prisma.recurringExpense.findFirst({
      where: { id, userId },
    });
    if (!expense)
      throw new ProposalRejectedError(`Recurring expense ${id} not found`);
    return expense;
  }
}
