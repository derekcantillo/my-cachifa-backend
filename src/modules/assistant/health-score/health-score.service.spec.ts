import { NotFoundException } from '@nestjs/common';
import {
  AccountType,
  InstallmentPlanStatus,
  Prisma,
  type Account,
} from '@prisma/client';
import type { CurrentUserService } from '@common/services/current-user.service';
import type {
  AccountsService,
  IAccountBalance,
} from '@modules/accounts/accounts.service';
import type { PrismaService } from '@modules/prisma/prisma.service';
import { HealthScoreService } from './health-score.service';

const USER_ID = 'user_1';
const D = (value: number) => new Prisma.Decimal(value);

// Three closed periods of synthetic data, newest first as Prisma returns them.
const PERIODS = [
  {
    id: 'p3',
    label: '29 oct',
    startDate: new Date('2026-10-29T05:00:00Z'),
    endDate: new Date('2026-11-27T05:00:00Z'),
  },
  {
    id: 'p2',
    label: '29 sep',
    startDate: new Date('2026-09-29T05:00:00Z'),
    endDate: new Date('2026-10-29T05:00:00Z'),
  },
  {
    id: 'p1',
    label: '28 ago',
    startDate: new Date('2026-08-28T05:00:00Z'),
    endDate: new Date('2026-09-29T05:00:00Z'),
  },
];

function account(
  id: string,
  type: AccountType,
  creditLimit: number | null = null,
): Account {
  return {
    id,
    userId: USER_ID,
    name: id,
    type,
    initialBalance: D(0),
    initialBalanceDate: null,
    institutionId: null,
    hasDebitCard: false,
    cardLast4: null,
    creditLimit: creditLimit === null ? null : D(creditLimit),
    statementDay: 30,
    paymentDueDay: 15,
    defaultMonthlyRate: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function setup() {
  const financialPeriodFindMany = jest.fn().mockResolvedValue(PERIODS);
  const prisma = {
    user: {
      findUniqueOrThrow: jest
        .fn()
        .mockResolvedValue({ targetSavingsPercentage: D(30) }),
    },
    financialPeriod: {
      findFirst: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(PERIODS.find((p) => p.id === where.id) ?? null),
      ),
      findMany: financialPeriodFindMany,
    },
    periodLedger: {
      findMany: jest.fn().mockResolvedValue(
        PERIODS.map((p) => ({
          periodId: p.id,
          income: D(10_000_000),
          expenses: D(7_000_000),
        })),
      ),
    },
    transaction: {
      groupBy: jest.fn(({ where }: { where: { tags?: unknown } }) =>
        Promise.resolve(
          where.tags
            ? [{ periodId: 'p2', _sum: { amount: D(90_000) } }]
            : PERIODS.map((p) => ({ periodId: p.id, _count: { _all: 30 } })),
        ),
      ),
    },
    budget: {
      findMany: jest.fn().mockResolvedValue([
        {
          periodId: 'p1',
          limitAmount: D(1_000_000),
          spentAmount: D(1_200_000),
        },
        { periodId: 'p1', limitAmount: D(2_000_000), spentAmount: D(500_000) },
      ]),
    },
    installmentPlan: {
      findMany: jest.fn().mockResolvedValue([
        {
          principal: D(1_200_000),
          installmentCount: 12,
          monthlyRate: D(2),
          // Installment 1 is billed on 30 Sep and paid on 15 Oct (inside p2).
          firstStatementDate: new Date('2026-09-30T00:00:00Z'),
          status: InstallmentPlanStatus.ACTIVE,
          settlementInstallment: null,
          account: { statementDay: 30, paymentDueDay: 15 },
        },
      ]),
    },
    recurringExpense: {
      aggregate: jest
        .fn()
        .mockResolvedValue({ _sum: { estimatedAmount: D(500_000) } }),
    },
    goal: {
      aggregate: jest
        .fn()
        .mockResolvedValue({ _sum: { currentAmount: D(1_000_000) } }),
    },
  };
  const balances: IAccountBalance[] = [
    {
      account: account('savings', AccountType.SAVINGS_ACCOUNT),
      currentBalance: D(15_000_000),
    },
    {
      account: account('visa', AccountType.CREDIT_CARD, 10_000_000),
      currentBalance: D(-2_000_000),
    },
  ];
  const service = new HealthScoreService(
    prisma as unknown as PrismaService,
    {
      getUserId: jest.fn().mockResolvedValue(USER_ID),
    } as unknown as CurrentUserService,
    {
      getBalances: jest.fn().mockResolvedValue(balances),
    } as unknown as AccountsService,
  );
  return { service, prisma, financialPeriodFindMany };
}

describe('HealthScoreService', () => {
  it('toma los 3 últimos períodos cerrados, del más viejo al más nuevo', async () => {
    const { service, financialPeriodFindMany } = setup();

    const score = await service.getHealthScore(
      undefined,
      new Date('2026-11-28T15:00:00Z'),
    );

    expect(financialPeriodFindMany).toHaveBeenCalledWith({
      where: { userId: USER_ID, endDate: { not: null } },
      orderBy: { startDate: 'desc' },
      take: 3,
    });
    expect(score.window.periods.map((p) => p.id)).toEqual(['p1', 'p2', 'p3']);
    expect(score.asOfPeriodId).toBe('p3');
    expect(score.computedAt).toBe('2026-11-28T15:00:00.000Z');
  });

  it('arma cada métrica con los datos de la base', async () => {
    const { service } = setup();

    const score = await service.getHealthScore();
    const byKey = Object.fromEntries(score.metrics.map((m) => [m.key, m]));

    // Debt per period: 500.000 fixed + in p2 the first installment (100.000)
    // with its estimated interest (2 % of 1.200.000 = 24.000) and in p3 the
    // second (100.000 + 2 % of 1.100.000 = 22.000).
    expect(byKey['DEBT_TO_INCOME']?.facts).toMatchObject({
      avgDebtPayments: (500_000 * 3 + 124_000 + 122_000) / 3,
    });
    // Credit use 2M / 10M; cushion (15M − 2M) / 7M.
    expect(byKey['CREDIT_USE']).toMatchObject({ value: 20 });
    expect(byKey['CUSHION_MONTHS']).toMatchObject({ value: 1.9 });
    // Budgets: 200.000 over 3.000.000 of limits in p1.
    expect(byKey['BUDGET_COMPLIANCE']).toMatchObject({ value: 93.3 });
    expect(byKey['BUDGET_COMPLIANCE']?.facts).toMatchObject({
      categoriesOver: 1,
    });
    // Tagged interest: 90.000 of 30.000.000.
    expect(byKey['FEES_AND_INTEREST']).toMatchObject({ value: 0.3 });
    expect(score.info.goalsSavings).toBe(1_000_000);
    expect(score.confidencePct).toBe(100);
  });

  it('con periodId la ventana termina en ese período', async () => {
    const { service, financialPeriodFindMany } = setup();

    await service.getHealthScore('p2');

    expect(financialPeriodFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId: USER_ID,
          endDate: { not: null },
          startDate: { lte: PERIODS[1]?.startDate },
        },
      }),
    );
  });

  it('404 con un período que no existe', async () => {
    const { service } = setup();

    await expect(service.getHealthScore('nope')).rejects.toThrow(
      NotFoundException,
    );
  });
});
