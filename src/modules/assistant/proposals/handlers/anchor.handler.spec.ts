import { BadRequestException, ConflictException } from '@nestjs/common';
import { AccountType, Prisma } from '@prisma/client';
import type { CurrentUserService } from '@common/services/current-user.service';
import type { AccountsService } from '@modules/accounts/accounts.service';
import type { BalanceAdjustmentsService } from '@modules/accounts/balance-adjustments.service';
import type { PrismaService } from '@modules/prisma/prisma.service';
import { AnchorProposalsService } from './anchor.handler';
import { PreviewService } from './preview.service';

const T0 = new Date('2026-11-01T10:00:00Z');

function setup(
  type: AccountType = AccountType.SAVINGS_ACCOUNT,
  creditLimit: number | null = null,
) {
  const account = {
    id: 'acc',
    userId: 'user_1',
    name: type === AccountType.CREDIT_CARD ? 'TC VISA' : 'Ahorros',
    type,
    initialBalance: new Prisma.Decimal(1_000_000),
    initialBalanceDate: new Date('2026-10-01T05:00:00Z'),
    creditLimit: creditLimit === null ? null : new Prisma.Decimal(creditLimit),
    updatedAt: T0,
  };
  const prisma = {
    account: {
      findFirst: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(where.id === 'acc' ? account : null),
      ),
      findMany: jest.fn().mockResolvedValue([account]),
    },
  };
  const accounts = {
    // Now 1.200.000; at the end of the anchor day it was 1.150.000 → 50.000 moved after.
    computeCurrentBalance: jest
      .fn()
      .mockResolvedValue(new Prisma.Decimal(1_200_000)),
    balanceAt: jest.fn().mockResolvedValue({ balance: 1_150_000 }),
  };
  const adjustments = {
    anchorToStatement: jest.fn().mockResolvedValue({
      adjustment: {
        id: 'adj_1',
        balanceBefore: 1_200_000,
        balanceAfter: 1_030_000,
      },
    }),
    revert: jest.fn().mockResolvedValue({}),
  };
  const currentUser = { getUserId: jest.fn().mockResolvedValue('user_1') };
  const preview = new PreviewService(
    prisma as unknown as PrismaService,
    currentUser as unknown as CurrentUserService,
    accounts as unknown as AccountsService,
    {} as never,
  );
  const handler = new AnchorProposalsService(
    prisma as unknown as PrismaService,
    currentUser as unknown as CurrentUserService,
    accounts as unknown as AccountsService,
    adjustments as unknown as BalanceAdjustmentsService,
    preview,
  );
  return { handler, accounts, adjustments };
}

const input = (overrides: Record<string, unknown>) => ({
  accountId: 'acc',
  cutDate: null,
  totalDebt: null,
  creditLimit: null,
  date: null,
  balance: null,
  reason: 'r',
  ...overrides,
});

describe('AnchorProposalsService', () => {
  it('cuenta: el saldo después es el del banco más lo que se movió después de ese día', async () => {
    const { handler, adjustments } = setup();

    const prepared = await handler.prepareFromTool(
      'propose_anchor_account',
      input({ date: '2026-11-05', balance: 980_000 }),
    );

    expect(prepared.payload).toEqual({
      targetId: 'acc',
      body: { date: '2026-11-05', balance: 980_000 },
    });
    expect(prepared.preview.accounts[0]).toMatchObject({
      balanceBefore: 1_200_000,
      balanceAfter: 1_030_000,
      delta: -170_000,
    });
    expect(prepared.targetUpdatedAt).toEqual(T0);
    expect(adjustments.anchorToStatement).not.toHaveBeenCalled();
  });

  it('tarjeta: −deuda del extracto; sin cupo exige creditLimit', async () => {
    const { handler } = setup(AccountType.CREDIT_CARD, null);

    await expect(
      handler.prepareFromTool(
        'propose_anchor_account',
        input({ cutDate: '2026-10-31', totalDebt: 4_539_024 }),
      ),
    ).rejects.toThrow(/needs creditLimit/);

    const prepared = await handler.prepareFromTool(
      'propose_anchor_account',
      input({
        cutDate: '2026-10-31',
        totalDebt: 4_539_024,
        creditLimit: 4_300_000,
      }),
    );
    expect(prepared.payload).toEqual({
      targetId: 'acc',
      body: {
        cutDate: '2026-10-31',
        totalDebt: 4_539_024,
        creditLimit: 4_300_000,
      },
    });
    // −4.539.024 + 50.000 moved after the cut.
    expect(prepared.preview.accounts[0]?.balanceAfter).toBe(-4_489_024);
    expect(prepared.preview.changes).toEqual([
      { field: 'creditLimit', before: null, after: 4_300_000 },
    ]);
  });

  it('una fecha futura o inválida no se propone', async () => {
    const { handler, accounts } = setup();
    accounts.balanceAt.mockRejectedValueOnce(
      new BadRequestException('date cannot be in the future'),
    );

    await expect(
      handler.prepareFromTool(
        'propose_anchor_account',
        input({ date: '2026-12-31', balance: 1 }),
      ),
    ).rejects.toThrow(/future/);
  });

  it('aplica con el servicio, guarda el ajuste como inversa y el efecto real', async () => {
    const { handler, adjustments } = setup();
    const prepared = await handler.prepareFromTool(
      'propose_anchor_account',
      input({ date: '2026-11-05', balance: 980_000 }),
    );

    const applied = await handler.apply(prepared);

    expect(adjustments.anchorToStatement).toHaveBeenCalledWith(
      'acc',
      expect.objectContaining({ date: '2026-11-05', balance: 980_000 }),
    );
    expect(applied).toMatchObject({
      inverse: {
        op: 'REVERT_ADJUSTMENT',
        accountId: 'acc',
        adjustmentId: 'adj_1',
      },
      effects: { acc: -17_000_000 },
    });
  });

  it('deshacer usa la reversión existente; un ajuste más nuevo es conflicto', async () => {
    const { handler, adjustments } = setup();
    const stored = {
      kind: 'ANCHOR_ACCOUNT',
      payload: {},
      before: null,
      targetId: 'acc',
      targetUpdatedAt: T0,
      inverse: {
        op: 'REVERT_ADJUSTMENT',
        accountId: 'acc',
        adjustmentId: 'adj_1',
      },
    };

    await expect(handler.revert(stored)).resolves.toMatchObject({ ok: true });
    expect(adjustments.revert).toHaveBeenCalledWith('acc', 'adj_1');

    adjustments.revert.mockRejectedValueOnce(
      new ConflictException('Revert the newer adjustment first'),
    );
    await expect(handler.revert(stored)).resolves.toEqual({
      ok: false,
      conflict: 'Revert the newer adjustment first',
    });
  });
});
