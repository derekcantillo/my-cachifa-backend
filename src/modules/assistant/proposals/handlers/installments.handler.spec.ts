import { BadRequestException } from '@nestjs/common';
import { AccountType } from '@prisma/client';
import type { CurrentUserService } from '@common/services/current-user.service';
import type { InstallmentPlansService } from '@modules/installment-plans/installment-plans.service';
import type { PrismaService } from '@modules/prisma/prisma.service';
import { InstallmentProposalsService } from './installments.handler';
import type { PreviewService } from './preview.service';

const CARD = {
  id: 'visa',
  name: 'TC VISA',
  type: AccountType.CREDIT_CARD,
  statementDay: 30,
  paymentDueDay: 15,
};

function setup(card: Record<string, unknown> | null = CARD) {
  const prisma = { account: { findFirst: jest.fn().mockResolvedValue(card) } };
  const plans = {
    findOne: jest.fn().mockResolvedValue({
      id: 'plan_1',
      description: 'Celular',
      installmentCount: 24,
      updatedAt: '2026-11-01T10:00:00.000Z',
      schedule: [
        {
          number: 9,
          state: 'RECOGNIZED',
          principal: 100_000,
          dueDate: '2026-10-15',
        },
        {
          number: 10,
          state: 'PENDING',
          principal: 100_000,
          dueDate: '2026-11-15',
        },
        {
          number: 11,
          state: 'FUTURE',
          principal: 100_000,
          dueDate: '2026-12-15',
        },
      ],
    }),
    create: jest.fn().mockResolvedValue({
      id: 'plan_new',
      updatedAt: '2026-11-09T10:00:00.000Z',
      financedPurchaseTransactionId: 'tx_fp',
    }),
    recognize: jest
      .fn()
      .mockResolvedValue({ updatedAt: '2026-11-09T10:00:00.000Z' }),
    remove: jest.fn().mockResolvedValue(undefined),
    unrecognize: jest.fn().mockResolvedValue({}),
  };
  const preview = {
    effectsOf: jest.fn().mockResolvedValue({ visa: -360_000_000 }),
    effectsOfTransaction: jest.fn().mockResolvedValue({ visa: -360_000_000 }),
    accountsPreview: jest
      .fn()
      .mockResolvedValue([{ id: 'visa', delta: -3_600_000 }]),
    plain: (p: object) => ({
      accounts: [],
      budgets: [],
      accountIds: [],
      days: [],
      warnings: [],
      ...p,
    }),
    changes: (_b: unknown, after: Record<string, unknown>) =>
      Object.entries(after).map(([field, v]) => ({
        field,
        before: null,
        after: v,
      })),
  };
  const handler = new InstallmentProposalsService(
    prisma as unknown as PrismaService,
    {
      getUserId: jest.fn().mockResolvedValue('user_1'),
    } as unknown as CurrentUserService,
    plans as unknown as InstallmentPlansService,
    preview as unknown as PreviewService,
  );
  return { handler, plans, preview };
}

const plan = (overrides: Record<string, unknown> = {}) => ({
  accountId: 'visa',
  kind: 'PURCHASE',
  description: 'Televisor',
  category: 'PERSONAL',
  principal: 3_600_000,
  installmentCount: 12,
  monthlyRate: null,
  startDate: '2026-11-05',
  firstStatementDate: null,
  billedBeforeTracking: null,
  recognizeInstallments: null,
  reason: 'r',
  ...overrides,
});

describe('InstallmentProposalsService', () => {
  it('una compra a cuotas sube la deuda de la tarjeta por el total y calcula la cuota', async () => {
    const { handler, preview, plans } = setup();

    const prepared = await handler.prepareFromTool(
      'propose_installment_plan',
      plan(),
    );

    expect(preview.effectsOf).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'FINANCED_PURCHASE',
        amount: 3_600_000,
        accountId: 'visa',
      }),
    );
    expect(prepared.preview.summary).toBe(
      'Televisor: 12 cuotas de capital de 300000 en TC VISA',
    );
    expect(prepared.preview.changes).toContainEqual({
      field: 'installmentAmount',
      before: null,
      after: 300_000,
    });
    expect(plans.create).not.toHaveBeenCalled();
  });

  it('LEGACY no mueve el saldo', async () => {
    const { handler, preview } = setup();

    await handler.prepareFromTool(
      'propose_installment_plan',
      plan({ kind: 'LEGACY', billedBeforeTracking: 8 }),
    );

    expect(preview.effectsOf).not.toHaveBeenCalled();
  });

  it.each([
    [null, /credit cards/],
    [{ ...CARD, type: AccountType.SAVINGS_ACCOUNT }, /credit cards/],
    [{ ...CARD, statementDay: null }, /no statement or due day/],
  ])('rechaza una cuenta que no sirve: %o', async (card, message) => {
    const { handler } = setup(card);

    await expect(
      handler.prepareFromTool('propose_installment_plan', plan()),
    ).rejects.toThrow(message);
  });

  it('solo se registra una cuota PENDING', async () => {
    const { handler } = setup();

    const prepared = await handler.prepareFromTool(
      'propose_register_installment',
      { planId: 'plan_1', number: 10, reason: 'r' },
    );
    expect(prepared.payload).toEqual({ planId: 'plan_1', number: 10 });

    await expect(
      handler.prepareFromTool('propose_register_installment', {
        planId: 'plan_1',
        number: 9,
        reason: 'r',
      }),
    ).rejects.toThrow(/RECOGNIZED/);
    await expect(
      handler.prepareFromTool('propose_register_installment', {
        planId: 'plan_1',
        number: 11,
        reason: 'r',
      }),
    ).rejects.toThrow(/FUTURE/);
    await expect(
      handler.prepareFromTool('propose_register_installment', {
        planId: 'plan_1',
        number: 30,
        reason: 'r',
      }),
    ).rejects.toThrow(/no installment 30/);
  });

  it('aplicar y deshacer con el servicio; un plan con cuotas registradas no se borra', async () => {
    const { handler, plans } = setup();
    const created = await handler.apply(
      await handler.prepareFromTool('propose_installment_plan', plan()),
    );
    const registered = await handler.apply(
      await handler.prepareFromTool('propose_register_installment', {
        planId: 'plan_1',
        number: 10,
        reason: 'r',
      }),
    );

    expect(created).toMatchObject({
      targetId: 'plan_new',
      inverse: { op: 'DELETE_PLAN', id: 'plan_new' },
      effects: { visa: -360_000_000 },
    });
    expect(registered.inverse).toEqual({
      op: 'UNRECOGNIZE',
      id: 'plan_1',
      number: 10,
    });

    await expect(
      handler.revert({
        kind: 'REGISTER_INSTALLMENT',
        payload: {},
        before: null,
        targetId: 'plan_1',
        targetUpdatedAt: null,
        inverse: registered.inverse,
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(plans.unrecognize).toHaveBeenCalledWith('plan_1', 10);

    plans.remove.mockRejectedValueOnce(
      new BadRequestException('The plan has registered installments'),
    );
    await expect(
      handler.revert({
        kind: 'CREATE_INSTALLMENT_PLAN',
        payload: {},
        before: null,
        targetId: 'plan_new',
        targetUpdatedAt: null,
        inverse: created.inverse,
      }),
    ).resolves.toEqual({
      ok: false,
      conflict: 'The plan has registered installments',
    });
  });
});
