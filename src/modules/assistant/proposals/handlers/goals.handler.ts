import {
  BadRequestException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { GoalStatus, PlanPhase, type Goal } from '@prisma/client';
import { CurrentUserService } from '@common/services/current-user.service';
import { CreateContributionDto } from '@modules/goals/dto/create-contribution.dto';
import { CreateGoalDto } from '@modules/goals/dto/create-goal.dto';
import { UpdateGoalDto } from '@modules/goals/dto/update-goal.dto';
import { GoalsService } from '@modules/goals/goals.service';
import { PrismaService } from '@modules/prisma/prisma.service';
import { ToolInputError } from '../../tools/read-tools.service';
import {
  compact,
  nullable,
  num,
  oneOf,
  str,
  strictTool,
  type ToolInput,
} from '../../tools/tool-input';
import { validateBody } from '../lib/dto-validation';
import { toMovementDate } from '../movement-proposals.service';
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

const PHASES = Object.values(PlanPhase);
const STATUSES = Object.values(GoalStatus);

export const GOAL_TOOLS = [
  strictTool(
    'propose_create_goal',
    'Propose a new savings goal. The monthly contribution it needs is computed by the backend (get_goals → plan), never by you.',
    {
      name: { type: 'string' },
      targetAmount: { type: 'number' },
      currentAmount: nullable('number', {
        description: 'Already saved; null = 0',
      }),
      targetDate: { type: 'string', description: 'YYYY-MM-DD' },
      phase: { type: 'string', enum: PHASES },
      status: nullable('string', { enum: [...STATUSES, null] }),
    },
  ),
  strictTool(
    'propose_update_goal',
    'Propose changing a goal (name, target, saved amount, date, phase, status: ACTIVE, PAUSED, COMPLETED). null leaves a field as it is. To add money use propose_goal_contribution.',
    {
      goalId: { type: 'string' },
      name: nullable('string'),
      targetAmount: nullable('number'),
      currentAmount: nullable('number'),
      targetDate: nullable('string', { description: 'YYYY-MM-DD' }),
      phase: nullable('string', { enum: [...PHASES, null] }),
      status: nullable('string', { enum: [...STATUSES, null] }),
    },
  ),
  strictTool(
    'propose_goal_contribution',
    'Propose a contribution to a goal: money set aside inside the accounts (it moves no account balance) that counts as savings in the period of its date.',
    {
      goalId: { type: 'string' },
      amount: { type: 'number' },
      contributedAt: nullable('string', {
        description: 'YYYY-MM-DD; null = today',
      }),
      note: nullable('string'),
    },
  ),
];

const FIELDS = [
  'name',
  'targetAmount',
  'currentAmount',
  'targetDate',
  'phase',
  'status',
] as const;

function snapshot(goal: Goal): Record<string, unknown> {
  return {
    name: goal.name,
    targetAmount: goal.targetAmount.toNumber(),
    currentAmount: goal.currentAmount.toNumber(),
    targetDate: goal.targetDate.toISOString(),
    phase: goal.phase,
    status: goal.status,
  };
}

const sameTime = (a: Date | null, b: Date | null) =>
  !!a && !!b && a.getTime() === b.getTime();

/** Goals and contributions (B.2). Settings stay out of reach. */
@Injectable()
export class GoalProposalsService implements ProposalHandler {
  readonly kinds = [
    'CREATE_GOAL',
    'UPDATE_GOAL',
    'CREATE_GOAL_CONTRIBUTION',
  ] as const;

  constructor(
    private readonly prisma: PrismaService,
    private readonly currentUser: CurrentUserService,
    private readonly goals: GoalsService,
    private readonly preview: PreviewService,
  ) {}

  async prepareFromTool(
    name: string,
    input: ToolInput,
  ): Promise<PreparedProposal> {
    switch (name) {
      case 'propose_create_goal': {
        const body = compact({
          name: str(input, 'name'),
          targetAmount: num(input, 'targetAmount'),
          currentAmount: num(input, 'currentAmount', false),
          targetDate: toMovementDate(str(input, 'targetDate')),
          phase: oneOf(input, 'phase', PHASES),
          status: oneOf(input, 'status', STATUSES, false),
        });
        validateBody(CreateGoalDto, body);
        return {
          kind: 'CREATE_GOAL',
          payload: body,
          preview: this.preview.plain({
            changes: this.preview.changes(null, body),
            summary: `Crear la meta ${String(body['name'])}`,
          }),
          before: null,
          targetId: null,
          targetUpdatedAt: null,
        };
      }
      case 'propose_update_goal': {
        const goal = await this.find(str(input, 'goalId') as string);
        const date = str(input, 'targetDate', false);
        const changes = compact({
          name: str(input, 'name', false),
          targetAmount: num(input, 'targetAmount', false),
          currentAmount: num(input, 'currentAmount', false),
          targetDate: date ? toMovementDate(date) : null,
          phase: oneOf(input, 'phase', PHASES, false),
          status: oneOf(input, 'status', STATUSES, false),
        });
        if (Object.keys(changes).length === 0)
          throw new ToolInputError('Nothing to change');
        validateBody(UpdateGoalDto, changes);
        const before = snapshot(goal);
        return {
          kind: 'UPDATE_GOAL',
          payload: { targetId: goal.id, changes },
          preview: this.preview.plain({
            changes: this.preview.changes(before, changes),
            summary: `Cambiar la meta ${goal.name}`,
          }),
          before,
          targetId: goal.id,
          targetUpdatedAt: goal.updatedAt,
        };
      }
      case 'propose_goal_contribution': {
        const goal = await this.find(str(input, 'goalId') as string);
        const body = compact({
          amount: num(input, 'amount'),
          contributedAt: toMovementDate(str(input, 'contributedAt', false)),
          note: str(input, 'note', false),
        });
        validateBody(CreateContributionDto, body);
        const current = goal.currentAmount.toNumber();
        const after = current + (body['amount'] as number);
        const completes = after >= goal.targetAmount.toNumber();
        return {
          kind: 'CREATE_GOAL_CONTRIBUTION',
          payload: { goalId: goal.id, body },
          preview: this.preview.plain({
            days: [String(body['contributedAt']).slice(0, 10)],
            changes: [
              { field: 'currentAmount', before: current, after },
              ...(completes && goal.status !== GoalStatus.COMPLETED
                ? [
                    {
                      field: 'status',
                      before: goal.status,
                      after: GoalStatus.COMPLETED,
                    },
                  ]
                : []),
            ],
            summary: `Aporte a la meta ${goal.name}`,
            warnings: [
              'A contribution moves no account balance: it counts as savings in the ledger of its period.',
            ],
          }),
          before: null,
          targetId: goal.id,
          targetUpdatedAt: null,
        };
      }
      default:
        throw new ToolInputError(`Unknown tool ${name}`);
    }
  }

  async apply(proposal: StoredProposal): Promise<AppliedProposal> {
    const payload = proposal.payload as Record<string, unknown>;
    switch (proposal.kind) {
      case 'CREATE_GOAL': {
        const created = await this.goals.create(
          validateBody(CreateGoalDto, payload),
        );
        return {
          targetId: created.id,
          targetUpdatedAt: new Date(created.updatedAt),
          inverse: { op: 'DELETE_GOAL', id: created.id },
          effects: {},
        };
      }
      case 'UPDATE_GOAL': {
        const id = payload['targetId'] as string;
        const changes = payload['changes'] as Record<string, unknown>;
        const before = proposal.before as Record<string, unknown>;
        const updated = await this.goals.update(
          id,
          validateBody(UpdateGoalDto, changes),
        );
        return {
          targetId: id,
          targetUpdatedAt: new Date(updated.updatedAt),
          inverse: {
            op: 'RESTORE_GOAL',
            id,
            fields: Object.fromEntries(
              FIELDS.filter((f) => f in changes).map((f) => [f, before[f]]),
            ),
          },
          effects: {},
        };
      }
      case 'CREATE_GOAL_CONTRIBUTION': {
        const goalId = payload['goalId'] as string;
        const known = new Set(
          (
            await this.prisma.goalContribution.findMany({
              where: { goalId },
              select: { id: true },
            })
          ).map((c) => c.id),
        );
        const goal = await this.goals.addContribution(
          goalId,
          validateBody(CreateContributionDto, payload['body']),
        );
        const contribution = goal.contributions.find((c) => !known.has(c.id));
        if (!contribution)
          throw new Error('The new contribution was not found');
        return {
          targetId: contribution.id,
          targetUpdatedAt: new Date(goal.updatedAt),
          inverse: {
            op: 'REMOVE_CONTRIBUTION',
            id: goalId,
            contributionId: contribution.id,
          },
          effects: {},
        };
      }
      default:
        throw new BadRequestException(`Unknown proposal kind ${proposal.kind}`);
    }
  }

  async revert(proposal: StoredProposal): Promise<RevertResult> {
    const inverse = proposal.inverse as Record<string, unknown> | null;
    const id = inverse?.['id'] as string | undefined;
    if (!inverse || !id) return { ok: false, conflict: 'No stored inverse' };
    try {
      switch (inverse['op']) {
        case 'DELETE_GOAL': {
          // Deleting it would take contributions Derek added since with it.
          const contributions = await this.prisma.goalContribution.count({
            where: { goalId: id },
          });
          if (contributions > 0) {
            return {
              ok: false,
              conflict: `The goal has ${contributions} contribution(s) since: undo them first`,
            };
          }
          await this.goals.remove(id);
          return { ok: true, targetId: id, targetUpdatedAt: null };
        }
        case 'RESTORE_GOAL': {
          const current = await this.find(id);
          if (!sameTime(current.updatedAt, proposal.targetUpdatedAt)) {
            return { ok: false, conflict: EDITED_AFTER };
          }
          const restored = await this.goals.update(
            id,
            inverse['fields'] as UpdateGoalDto,
          );
          return {
            ok: true,
            targetId: id,
            targetUpdatedAt: new Date(restored.updatedAt),
          };
        }
        case 'REMOVE_CONTRIBUTION': {
          await this.goals.removeContribution(
            id,
            inverse['contributionId'] as string,
          );
          return {
            ok: true,
            targetId: inverse['contributionId'] as string,
            targetUpdatedAt: null,
          };
        }
        default:
          return { ok: false, conflict: 'Unknown inverse' };
      }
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
    if (proposal.kind !== 'UPDATE_GOAL') return undefined;
    try {
      return (await this.find(proposal.targetId as string)).updatedAt;
    } catch (error) {
      if (error instanceof ProposalRejectedError) return null;
      throw error;
    }
  }

  private async find(id: string): Promise<Goal> {
    const userId = await this.currentUser.getUserId();
    const goal = await this.prisma.goal.findFirst({ where: { id, userId } });
    if (!goal) throw new ProposalRejectedError(`Goal ${id} not found`);
    return goal;
  }
}
