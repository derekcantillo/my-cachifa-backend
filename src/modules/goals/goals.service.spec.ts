import { NotFoundException } from '@nestjs/common';
import { GoalStatus, PlanPhase, Prisma } from '@prisma/client';
import type { CurrentUserService } from '@common/services/current-user.service';
import type { BudgetRecalculationService } from '@modules/budgets/budget-recalculation.service';
import type { PrismaService } from '@modules/prisma/prisma.service';
import { GoalsService } from './goals.service';

const D = (n: number) => new Prisma.Decimal(n);
const AT = new Date('2026-10-10T17:00:00Z');

function setup(status: GoalStatus, currentAmount: number) {
  const goal = {
    id: 'goal_1',
    userId: 'user_1',
    name: 'Viaje',
    targetAmount: D(1_000_000),
    currentAmount: D(currentAmount),
    targetDate: new Date('2027-06-01T05:00:00Z'),
    phase: PlanPhase.PHASE_2_OPTIMIZATION,
    status,
    createdAt: AT,
    updatedAt: AT,
    contributions: [
      {
        id: 'c1',
        goalId: 'goal_1',
        amount: D(300_000),
        note: null,
        contributedAt: AT,
        createdAt: AT,
      },
    ],
  };
  const tx = {
    goalContribution: { delete: jest.fn().mockResolvedValue({}) },
    goal: {
      update: jest.fn(
        ({
          data,
        }: {
          data: {
            currentAmount: { decrement: Prisma.Decimal };
            status?: GoalStatus;
          };
        }) =>
          Promise.resolve({
            ...goal,
            currentAmount: goal.currentAmount.minus(
              data.currentAmount.decrement,
            ),
            status: data.status ?? goal.status,
            contributions: [],
          }),
      ),
    },
  };
  const prisma = {
    goal: { findFirst: jest.fn().mockResolvedValue(goal) },
    $transaction: jest.fn((run: (client: typeof tx) => Promise<unknown>) =>
      run(tx),
    ),
  };
  const recalculateFrom = jest.fn().mockResolvedValue(undefined);
  const service = new GoalsService(
    prisma as unknown as PrismaService,
    {
      getUserId: jest.fn().mockResolvedValue('user_1'),
    } as unknown as CurrentUserService,
    { recalculateFrom } as unknown as BudgetRecalculationService,
  );
  return { service, tx, recalculateFrom };
}

describe('GoalsService.removeContribution', () => {
  it('borra el aporte, baja lo ahorrado y recalcula desde su fecha', async () => {
    const { service, tx, recalculateFrom } = setup(GoalStatus.ACTIVE, 500_000);

    const goal = await service.removeContribution('goal_1', 'c1');

    expect(tx.goalContribution.delete).toHaveBeenCalledWith({
      where: { id: 'c1' },
    });
    expect(goal.currentAmount).toBe(200_000);
    expect(goal.status).toBe(GoalStatus.ACTIVE);
    expect(recalculateFrom).toHaveBeenCalledWith(tx, 'user_1', AT);
  });

  it('una meta completada vuelve a ACTIVE si queda por debajo de su objetivo', async () => {
    const { service } = setup(GoalStatus.COMPLETED, 1_100_000);

    expect((await service.removeContribution('goal_1', 'c1')).status).toBe(
      GoalStatus.ACTIVE,
    );
  });

  it('sigue COMPLETED si aún alcanza el objetivo; PAUSED no cambia', async () => {
    expect(
      (
        await setup(GoalStatus.COMPLETED, 1_400_000).service.removeContribution(
          'goal_1',
          'c1',
        )
      ).status,
    ).toBe(GoalStatus.COMPLETED);
    expect(
      (
        await setup(GoalStatus.PAUSED, 500_000).service.removeContribution(
          'goal_1',
          'c1',
        )
      ).status,
    ).toBe(GoalStatus.PAUSED);
  });

  it('404 si el aporte no es de esa meta', async () => {
    const { service, tx } = setup(GoalStatus.ACTIVE, 500_000);

    await expect(service.removeContribution('goal_1', 'other')).rejects.toThrow(
      NotFoundException,
    );
    expect(tx.goalContribution.delete).not.toHaveBeenCalled();
  });
});
