import { GoalStatus, PlanPhase, Prisma } from '@prisma/client';
import type { CurrentUserService } from '@common/services/current-user.service';
import type { GoalsService } from '@modules/goals/goals.service';
import type { PrismaService } from '@modules/prisma/prisma.service';
import { GoalProposalsService } from './goals.handler';
import { PreviewService } from './preview.service';

const T0 = new Date('2026-11-01T10:00:00Z');
const T1 = new Date('2026-11-09T10:00:00Z');

function setup(contributionsCount = 0) {
  const store = {
    goal: {
      id: 'goal_1',
      userId: 'user_1',
      name: 'Viaje',
      targetAmount: new Prisma.Decimal(1_000_000),
      currentAmount: new Prisma.Decimal(800_000),
      targetDate: new Date('2027-06-01T17:00:00Z'),
      phase: PlanPhase.PHASE_2_OPTIMIZATION,
      status: GoalStatus.ACTIVE,
      updatedAt: T0,
    },
  };
  const prisma = {
    goal: {
      findFirst: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(where.id === 'goal_1' ? store.goal : null),
      ),
    },
    goalContribution: {
      findMany: jest.fn().mockResolvedValue([{ id: 'c_old' }]),
      count: jest.fn().mockResolvedValue(contributionsCount),
    },
  };
  const goals = {
    create: jest
      .fn()
      .mockResolvedValue({ id: 'goal_new', updatedAt: T1.toISOString() }),
    update: jest.fn((id: string, dto: Record<string, unknown>) => {
      Object.assign(store.goal, dto, { updatedAt: T1 });
      return Promise.resolve({ id, updatedAt: T1.toISOString() });
    }),
    remove: jest.fn().mockResolvedValue(undefined),
    addContribution: jest.fn().mockResolvedValue({
      updatedAt: T1.toISOString(),
      contributions: [{ id: 'c_new' }, { id: 'c_old' }],
    }),
    removeContribution: jest.fn().mockResolvedValue({}),
  };
  const currentUser = { getUserId: jest.fn().mockResolvedValue('user_1') };
  const handler = new GoalProposalsService(
    prisma as unknown as PrismaService,
    currentUser as unknown as CurrentUserService,
    goals as unknown as GoalsService,
    new PreviewService(
      prisma as never,
      currentUser as never,
      {} as never,
      {} as never,
    ),
  );
  return { handler, goals, store };
}

describe('GoalProposalsService', () => {
  it('crear una meta: el DTO de la API, fecha a mediodía de Bogotá', async () => {
    const { handler, goals } = setup();

    const prepared = await handler.prepareFromTool('propose_create_goal', {
      name: 'Carro',
      targetAmount: 20_000_000,
      currentAmount: null,
      targetDate: '2027-12-01',
      phase: 'PHASE_3_VEHICLE_PURCHASE',
      status: null,
      reason: 'r',
    });

    expect(prepared.payload).toEqual({
      name: 'Carro',
      targetAmount: 20_000_000,
      targetDate: '2027-12-01T17:00:00.000Z',
      phase: 'PHASE_3_VEHICLE_PURCHASE',
    });
    expect(goals.create).not.toHaveBeenCalled();
  });

  it('un aporte que completa la meta lo muestra; deshacerlo usa el DELETE nuevo', async () => {
    const { handler, goals } = setup();
    const prepared = await handler.prepareFromTool(
      'propose_goal_contribution',
      {
        goalId: 'goal_1',
        amount: 200_000,
        contributedAt: '2026-11-08',
        note: null,
        reason: 'r',
      },
    );

    expect(prepared.preview.changes).toEqual([
      { field: 'currentAmount', before: 800_000, after: 1_000_000 },
      { field: 'status', before: 'ACTIVE', after: 'COMPLETED' },
    ]);
    expect(prepared.preview.accounts).toEqual([]);

    const applied = await handler.apply(prepared);
    expect(applied.inverse).toEqual({
      op: 'REMOVE_CONTRIBUTION',
      id: 'goal_1',
      contributionId: 'c_new',
    });
    await expect(
      handler.revert({ ...prepared, ...applied }),
    ).resolves.toMatchObject({ ok: true });
    expect(goals.removeContribution).toHaveBeenCalledWith('goal_1', 'c_new');
  });

  it('editar y deshacer restaura los campos; editada después es conflicto', async () => {
    const { handler, goals, store } = setup();
    const prepared = await handler.prepareFromTool('propose_update_goal', {
      goalId: 'goal_1',
      name: null,
      targetAmount: null,
      currentAmount: null,
      targetDate: null,
      phase: null,
      status: 'PAUSED',
      reason: 'r',
    });
    const applied = await handler.apply(prepared);
    expect(applied.inverse).toEqual({
      op: 'RESTORE_GOAL',
      id: 'goal_1',
      fields: { status: 'ACTIVE' },
    });

    await expect(
      handler.revert({ ...prepared, ...applied }),
    ).resolves.toMatchObject({ ok: true });
    expect(goals.update).toHaveBeenLastCalledWith('goal_1', {
      status: 'ACTIVE',
    });

    store.goal.updatedAt = new Date('2026-11-10T00:00:00Z');
    await expect(
      handler.revert({ ...prepared, ...applied }),
    ).resolves.toMatchObject({ ok: false });
  });

  it('deshacer una meta creada no la borra si ya tiene aportes', async () => {
    const created = {
      kind: 'CREATE_GOAL',
      payload: {},
      before: null,
      targetId: 'goal_new',
      targetUpdatedAt: T1,
      inverse: { op: 'DELETE_GOAL', id: 'goal_new' },
    };

    const used = setup(2);
    await expect(used.handler.revert(created)).resolves.toMatchObject({
      ok: false,
    });
    expect(used.goals.remove).not.toHaveBeenCalled();

    const free = setup(0);
    await expect(free.handler.revert(created)).resolves.toMatchObject({
      ok: true,
    });
    expect(free.goals.remove).toHaveBeenCalledWith('goal_new');
  });
});
