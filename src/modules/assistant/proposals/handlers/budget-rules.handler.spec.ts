import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { CurrentUserService } from '@common/services/current-user.service';
import type { BudgetRulesService } from '@modules/budget-rules/budget-rules.service';
import type { PrismaService } from '@modules/prisma/prisma.service';
import { ProposalInvalidError } from '../lib/dto-validation';
import { BudgetRuleProposalsService } from './budget-rules.handler';
import { PreviewService } from './preview.service';

function setup(initial: Record<string, number>) {
  const rules = new Map(Object.entries(initial));
  const prisma = {
    budgetRule: {
      findMany: jest.fn(() =>
        Promise.resolve(
          [...rules].map(([category, pct]) => ({
            category,
            targetPercentage: new Prisma.Decimal(pct),
          })),
        ),
      ),
    },
  };
  const service = {
    upsertMany: jest.fn(
      (dto: { rules: { category: string; targetPercentage: number }[] }) => {
        for (const r of dto.rules) rules.set(r.category, r.targetPercentage);
        return Promise.resolve({});
      },
    ),
    remove: jest.fn((category: string) => {
      if (!rules.delete(category))
        return Promise.reject(new NotFoundException('none'));
      return Promise.resolve();
    }),
  };
  const currentUser = { getUserId: jest.fn().mockResolvedValue('user_1') };
  const handler = new BudgetRuleProposalsService(
    prisma as unknown as PrismaService,
    currentUser as unknown as CurrentUserService,
    service as unknown as BudgetRulesService,
    new PreviewService(
      prisma as never,
      currentUser as never,
      {} as never,
      {} as never,
    ),
  );
  return { handler, service, rules };
}

const propose = (
  rules: { category: string; targetPercentage: number | null }[],
) => ({ rules, reason: 'r' });

describe('BudgetRuleProposalsService', () => {
  it('cambia, crea y borra reglas; aplicar y deshacer deja todo como estaba', async () => {
    const { handler, service, rules } = setup({ FOOD: 20, ENTERTAINMENT: 10 });

    const prepared = await handler.prepareFromTool(
      'propose_budget_rules',
      propose([
        { category: 'FOOD', targetPercentage: 25 },
        { category: 'HEALTH', targetPercentage: 5 },
        { category: 'ENTERTAINMENT', targetPercentage: null },
      ]),
    );
    expect(prepared.preview.changes).toEqual([
      { field: 'FOOD', before: 20, after: 25 },
      { field: 'HEALTH', before: null, after: 5 },
      { field: 'ENTERTAINMENT', before: 10, after: null },
    ]);
    expect(prepared.preview.summary).toBe(
      'Reglas de presupuesto: 3 categoría(s); suman 30 %',
    );
    expect(service.upsertMany).not.toHaveBeenCalled();

    const applied = await handler.apply(prepared);
    expect(Object.fromEntries(rules)).toEqual({ FOOD: 25, HEALTH: 5 });
    expect(service.remove).toHaveBeenCalledWith('ENTERTAINMENT');

    await expect(
      handler.revert({ ...prepared, ...applied }),
    ).resolves.toMatchObject({ ok: true });
    expect(Object.fromEntries(rules)).toEqual({ FOOD: 20, ENTERTAINMENT: 10 });
  });

  it('si Derek cambió una regla después, deshacer es conflicto y no toca nada', async () => {
    const { handler, rules } = setup({ FOOD: 20 });
    const prepared = await handler.prepareFromTool(
      'propose_budget_rules',
      propose([{ category: 'FOOD', targetPercentage: 25 }]),
    );
    const applied = await handler.apply(prepared);
    rules.set('FOOD', 30);

    const result = await handler.revert({ ...prepared, ...applied });

    expect(result).toMatchObject({ ok: false });
    expect(rules.get('FOOD')).toBe(30);
  });

  it('avisa si pasan de 100 % y rechaza lo inválido o lo que no cambia', async () => {
    const { handler } = setup({ FOOD: 60 });

    const prepared = await handler.prepareFromTool(
      'propose_budget_rules',
      propose([{ category: 'HOUSING', targetPercentage: 50 }]),
    );
    expect(prepared.preview.warnings).toContain(
      'The rules add up to more than 100 % of the budget base.',
    );

    await expect(
      handler.prepareFromTool(
        'propose_budget_rules',
        propose([{ category: 'FOOD', targetPercentage: 150 }]),
      ),
    ).rejects.toThrow(ProposalInvalidError);
    await expect(
      handler.prepareFromTool(
        'propose_budget_rules',
        propose([{ category: 'FOOD', targetPercentage: 60 }]),
      ),
    ).rejects.toThrow(/already like that/);
    await expect(
      handler.prepareFromTool(
        'propose_budget_rules',
        propose([
          { category: 'FOOD', targetPercentage: 1 },
          { category: 'FOOD', targetPercentage: 2 },
        ]),
      ),
    ).rejects.toThrow(/twice/);
    await expect(
      handler.prepareFromTool('propose_budget_rules', propose([])),
    ).rejects.toThrow(/non-empty/);
  });
});
