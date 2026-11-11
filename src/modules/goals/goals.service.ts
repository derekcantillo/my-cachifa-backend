import { Injectable, NotFoundException } from '@nestjs/common';
import { GoalStatus, Prisma } from '@prisma/client';
import { CurrentUserService } from '@common/services/current-user.service';
import { BudgetRecalculationService } from '@modules/budgets/budget-recalculation.service';
import { earliestDate } from '@modules/financial-periods/financial-period.service';
import { CASCADE_TRANSACTION_OPTIONS } from '@modules/period-ledger/period-ledger.constants';
import { PrismaService } from '@modules/prisma/prisma.service';
import type { CreateContributionDto } from './dto/create-contribution.dto';
import type { CreateGoalDto } from './dto/create-goal.dto';
import type { UpdateGoalDto } from './dto/update-goal.dto';
import {
  toGoalResponse,
  type GoalWithContributions,
  type IGoalResponse,
} from './interfaces/goal-response.interface';

const CONTRIBUTIONS_DESC = {
  contributions: { orderBy: { contributedAt: 'desc' as const } },
};

@Injectable()
export class GoalsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly currentUser: CurrentUserService,
    private readonly budgetRecalculation: BudgetRecalculationService,
  ) {}

  async findAll(): Promise<IGoalResponse[]> {
    const userId = await this.currentUser.getUserId();

    const goals = await this.prisma.goal.findMany({
      where: { userId },
      include: CONTRIBUTIONS_DESC,
      orderBy: { createdAt: 'asc' },
    });

    const now = new Date();
    return goals.map((goal) => toGoalResponse(goal, now));
  }

  async findOne(id: string): Promise<IGoalResponse> {
    const userId = await this.currentUser.getUserId();
    return toGoalResponse(await this.findOwned(id, userId));
  }

  async create(dto: CreateGoalDto): Promise<IGoalResponse> {
    const userId = await this.currentUser.getUserId();

    const created = await this.prisma.goal.create({
      data: {
        userId,
        name: dto.name,
        targetAmount: new Prisma.Decimal(dto.targetAmount),
        currentAmount: new Prisma.Decimal(dto.currentAmount ?? 0),
        targetDate: new Date(dto.targetDate),
        phase: dto.phase,
        status: dto.status ?? GoalStatus.ACTIVE,
      },
      include: CONTRIBUTIONS_DESC,
    });

    return toGoalResponse(created);
  }

  async update(id: string, dto: UpdateGoalDto): Promise<IGoalResponse> {
    const userId = await this.currentUser.getUserId();
    await this.findOwned(id, userId);

    const updated = await this.prisma.goal.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.targetAmount !== undefined
          ? { targetAmount: new Prisma.Decimal(dto.targetAmount) }
          : {}),
        ...(dto.currentAmount !== undefined
          ? { currentAmount: new Prisma.Decimal(dto.currentAmount) }
          : {}),
        ...(dto.targetDate !== undefined
          ? { targetDate: new Date(dto.targetDate) }
          : {}),
        ...(dto.phase !== undefined ? { phase: dto.phase } : {}),
        ...(dto.status !== undefined ? { status: dto.status } : {}),
      },
      include: CONTRIBUTIONS_DESC,
    });

    return toGoalResponse(updated);
  }

  async remove(id: string): Promise<void> {
    const userId = await this.currentUser.getUserId();
    const goal = await this.findOwned(id, userId);

    // Borrar la meta se lleva sus aportes (FK en cascada): los períodos en
    // que se aportó recuperan ese dinero como disponible.
    const contributionDates = goal.contributions.map(
      (contribution) => contribution.contributedAt,
    );

    await this.prisma.$transaction(async (tx) => {
      await tx.goal.delete({ where: { id } });
      if (contributionDates.length > 0) {
        await this.budgetRecalculation.recalculateFrom(
          tx,
          userId,
          earliestDate(...contributionDates),
        );
      }
    }, CASCADE_TRANSACTION_OPTIONS);
  }

  async addContribution(
    id: string,
    dto: CreateContributionDto,
  ): Promise<IGoalResponse> {
    const userId = await this.currentUser.getUserId();
    const goal = await this.findOwned(id, userId);

    const amount = new Prisma.Decimal(dto.amount);
    const nextCurrentAmount = goal.currentAmount.add(amount);
    const reachedTarget = nextCurrentAmount.greaterThanOrEqualTo(
      goal.targetAmount,
    );
    const contributedAt = dto.contributedAt
      ? new Date(dto.contributedAt)
      : new Date();

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.goalContribution.create({
        data: { goalId: id, amount, note: dto.note ?? null, contributedAt },
      });

      const goalAfter = await tx.goal.update({
        where: { id },
        data: {
          currentAmount: { increment: amount },
          ...(reachedTarget ? { status: GoalStatus.COMPLETED } : {}),
        },
        include: CONTRIBUTIONS_DESC,
      });

      await this.budgetRecalculation.recalculateFrom(tx, userId, contributedAt);

      return goalAfter;
    }, CASCADE_TRANSACTION_OPTIONS);

    return toGoalResponse(updated);
  }

  /**
   * Deletes one contribution: the goal gives the money back (`currentAmount`
   * goes down) and the period of the contribution recovers it as available.
   * A goal that this contribution had completed goes back to ACTIVE if it is
   * now below its target. 404 if the contribution is not of this goal.
   */
  async removeContribution(
    id: string,
    contributionId: string,
  ): Promise<IGoalResponse> {
    const userId = await this.currentUser.getUserId();
    const goal = await this.findOwned(id, userId);
    const contribution = goal.contributions.find(
      (item) => item.id === contributionId,
    );
    if (!contribution) {
      throw new NotFoundException(
        `Contribution ${contributionId} not found in goal ${id}`,
      );
    }
    const nextCurrentAmount = goal.currentAmount.minus(contribution.amount);
    const reopen =
      goal.status === GoalStatus.COMPLETED &&
      nextCurrentAmount.lessThan(goal.targetAmount);

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.goalContribution.delete({ where: { id: contributionId } });
      const goalAfter = await tx.goal.update({
        where: { id },
        data: {
          currentAmount: { decrement: contribution.amount },
          ...(reopen ? { status: GoalStatus.ACTIVE } : {}),
        },
        include: CONTRIBUTIONS_DESC,
      });
      await this.budgetRecalculation.recalculateFrom(
        tx,
        userId,
        contribution.contributedAt,
      );
      return goalAfter;
    }, CASCADE_TRANSACTION_OPTIONS);

    return toGoalResponse(updated);
  }

  private async findOwned(
    id: string,
    userId: string,
  ): Promise<GoalWithContributions> {
    const goal = await this.prisma.goal.findFirst({
      where: { id, userId },
      include: CONTRIBUTIONS_DESC,
    });

    if (!goal) {
      throw new NotFoundException(`Goal ${id} not found`);
    }

    return goal;
  }
}
