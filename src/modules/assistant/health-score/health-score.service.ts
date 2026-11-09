import { Injectable, NotFoundException } from '@nestjs/common';
import {
  AccountType,
  Category,
  InstallmentPlanStatus,
  Prisma,
  TransactionType,
  type FinancialPeriod,
} from '@prisma/client';
import { CurrentUserService } from '@common/services/current-user.service';
import { AccountsService } from '@modules/accounts/accounts.service';
import { creditCardFigures } from '@modules/accounts/lib/credit-card';
import {
  buildSchedule,
  financialNoon,
  fromDbDate,
  inRange,
} from '@modules/installment-plans/lib/installment-schedule';
import { PrismaService } from '@modules/prisma/prisma.service';
import {
  computeHealthScore,
  type HealthCardInput,
  type HealthPeriodInput,
  type HealthScore,
} from './lib/health-score';

/** Closed periods the score looks at (D.1). */
export const HEALTH_WINDOW_PERIODS = 3;

/** Tags that mark card interest and handling fees (C.9, J.14). */
export const FEE_TAGS = ['interes', 'cuota-manejo'];

const EXPENSE_TYPES = [TransactionType.EXPENSE, TransactionType.DEBT_PAYMENT];

export interface IHealthScoreResponse extends HealthScore {
  /** ISO instant the snapshot figures (balances, cards) were read. */
  computedAt: string;
  /** The window ends with this period (the given one if closed, else the last closed one). */
  asOfPeriodId: string | null;
}

/**
 * Gathers the figures of the thermometer from the data that already exists and
 * scores them with `computeHealthScore`. Read-only: it never builds missing
 * ledgers or periods (a period without its ledger counts as without data).
 */
@Injectable()
export class HealthScoreService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly currentUser: CurrentUserService,
    private readonly accounts: AccountsService,
  ) {}

  async getHealthScore(
    periodId?: string,
    now: Date = new Date(),
  ): Promise<IHealthScoreResponse> {
    const userId = await this.currentUser.getUserId();
    const window = await this.windowFor(userId, periodId);
    const windowIds = window.map((period) => period.id);

    const [
      user,
      balances,
      ledgers,
      expenseRows,
      budgets,
      fees,
      plans,
      debtFixed,
      goals,
    ] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: { targetSavingsPercentage: true },
      }),
      this.accounts.getBalances(userId),
      this.prisma.periodLedger.findMany({
        where: { userId, periodId: { in: windowIds } },
      }),
      this.prisma.transaction.groupBy({
        by: ['periodId'],
        where: {
          userId,
          periodId: { in: windowIds },
          type: { in: EXPENSE_TYPES },
        },
        _count: { _all: true },
      }),
      this.prisma.budget.findMany({
        where: { userId, periodId: { in: windowIds } },
        select: { periodId: true, limitAmount: true, spentAmount: true },
      }),
      this.prisma.transaction.groupBy({
        by: ['periodId'],
        where: {
          userId,
          periodId: { in: windowIds },
          type: TransactionType.EXPENSE,
          tags: { hasSome: FEE_TAGS },
        },
        _sum: { amount: true },
      }),
      this.prisma.installmentPlan.findMany({
        where: { userId },
        include: {
          account: { select: { statementDay: true, paymentDueDay: true } },
        },
      }),
      this.prisma.recurringExpense.aggregate({
        where: { userId, active: true, category: Category.DEBT },
        _sum: { estimatedAmount: true },
      }),
      this.prisma.goal.aggregate({
        where: { userId },
        _sum: { currentAmount: true },
      }),
    ]);

    const num = (value: Prisma.Decimal | null | undefined) =>
      value ? value.toNumber() : 0;
    const ledgerBy = new Map(
      ledgers.map((ledger) => [ledger.periodId, ledger]),
    );
    const rowsBy = new Map(
      expenseRows.map((row) => [row.periodId, row._count._all]),
    );
    const feesBy = new Map(fees.map((row) => [row.periodId, row._sum.amount]));
    const monthlyDebtFixed = num(debtFixed._sum.estimatedAmount);

    const periods: HealthPeriodInput[] = window.map((period) => {
      const ledger = ledgerBy.get(period.id);
      const periodBudgets = budgets.filter((b) => b.periodId === period.id);
      const over = periodBudgets.map((b) =>
        Math.max(0, num(b.spentAmount) - num(b.limitAmount)),
      );
      return {
        id: period.id,
        label: period.label,
        income: num(ledger?.income),
        expenses: num(ledger?.expenses),
        // Without its ledger the period counts as without data.
        expenseRows: ledger ? (rowsBy.get(period.id) ?? 0) : 0,
        debtPayments: this.installmentsDue(plans, period) + monthlyDebtFixed,
        budgetLimit: periodBudgets.reduce((t, b) => t + num(b.limitAmount), 0),
        budgetOverspend: over.reduce((t, v) => t + v, 0),
        categoriesOver: over.filter((v) => v > 0).length,
        feesAndInterest: num(feesBy.get(period.id)),
      };
    });

    const cards: HealthCardInput[] = balances
      .filter(({ account }) => account.type === AccountType.CREDIT_CARD)
      .map(({ account, currentBalance }) => {
        if (!account.creditLimit) {
          return {
            id: account.id,
            name: account.name,
            configured: false,
            debt: null,
            creditLimit: null,
            overLimit: null,
          };
        }
        const figures = creditCardFigures(currentBalance, account.creditLimit);
        return {
          id: account.id,
          name: account.name,
          configured: true,
          debt: figures.debt.toNumber(),
          creditLimit: account.creditLimit.toNumber(),
          overLimit: figures.overLimit.toNumber(),
        };
      });
    const liquidBalance = balances
      .filter(({ account }) => account.type !== AccountType.CREDIT_CARD)
      .reduce(
        (total, { currentBalance }) => total + currentBalance.toNumber(),
        0,
      );

    const score = computeHealthScore({
      periods,
      targetSavingsPercentage: user.targetSavingsPercentage.toNumber(),
      liquidBalance,
      goalsSavings: num(goals._sum.currentAmount),
      cards,
      latePayment: null,
    });

    return {
      ...score,
      computedAt: now.toISOString(),
      asOfPeriodId: window[window.length - 1]?.id ?? null,
    };
  }

  /**
   * Up to 3 closed periods, oldest first, ending with `periodId` if it is
   * closed, or with the last closed one before it (or before today).
   */
  private async windowFor(
    userId: string,
    periodId: string | undefined,
  ): Promise<FinancialPeriod[]> {
    let until: Date | null = null;
    if (periodId) {
      const period = await this.prisma.financialPeriod.findFirst({
        where: { id: periodId, userId },
      });
      if (!period) {
        throw new NotFoundException(`FinancialPeriod ${periodId} not found`);
      }
      until = period.startDate;
    }
    const closed = await this.prisma.financialPeriod.findMany({
      where: {
        userId,
        endDate: { not: null },
        ...(until ? { startDate: { lte: until } } : {}),
      },
      orderBy: { startDate: 'desc' },
      take: HEALTH_WINDOW_PERIODS,
    });
    return closed.reverse();
  }

  /**
   * Installment principal plus estimated interest of every plan installment
   * whose payment date falls in the period: tracked or not, recognized as an
   * expense or not (it is what the card charges), up to the settlement.
   */
  private installmentsDue(
    plans: Prisma.InstallmentPlanGetPayload<{
      include: {
        account: { select: { statementDay: true; paymentDueDay: true } };
      };
    }>[],
    period: FinancialPeriod,
  ): number {
    if (!period.endDate) return 0;
    let total = 0;
    for (const plan of plans) {
      const { statementDay, paymentDueDay } = plan.account;
      if (statementDay === null || paymentDueDay === null) continue;
      const lastNumber =
        plan.status === InstallmentPlanStatus.SETTLED
          ? (plan.settlementInstallment ?? 0)
          : plan.installmentCount;
      const schedule = buildSchedule(
        {
          principal: plan.principal,
          installmentCount: plan.installmentCount,
          monthlyRate: plan.monthlyRate,
          firstStatementDate: fromDbDate(plan.firstStatementDate),
        },
        { statementDay, paymentDueDay },
      );
      for (const installment of schedule) {
        if (installment.number > lastNumber) break;
        if (
          inRange(
            financialNoon(installment.dueDate),
            period.startDate,
            period.endDate,
          )
        ) {
          total += installment.principal
            .plus(installment.estimatedInterest)
            .toNumber();
        }
      }
    }
    return total;
  }
}
