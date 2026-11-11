import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { CurrentUserService } from '@common/services/current-user.service';
import type { LoansService } from '@modules/loans/loans.service';
import type { PrismaService } from '@modules/prisma/prisma.service';
import { LoanProposalsService } from './loans.handler';
import type { PreviewService } from './preview.service';

function setup(accountId: string | null = 'savings') {
  const loan = {
    id: 'loan_1',
    userId: 'user_1',
    borrowerName: 'PERSONA DE PRUEBA',
    amount: new Prisma.Decimal(4_000_000),
    amountRepaid: new Prisma.Decimal(1_000_000),
    loanDate: new Date('2026-07-01T15:00:00Z'),
    accountId,
  };
  const prisma = {
    loan: {
      findFirst: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(where.id === 'loan_1' ? loan : null),
      ),
    },
    loanRepayment: {
      findMany: jest.fn().mockResolvedValue([{ id: 'rep_old' }]),
    },
    transaction: { findFirst: jest.fn().mockResolvedValue({ id: 'tx_rep' }) },
  };
  const loans = {
    addRepayment: jest.fn().mockResolvedValue({
      updatedAt: '2026-11-09T10:00:00.000Z',
      repayments: [{ id: 'rep_new' }, { id: 'rep_old' }],
    }),
    removeRepayment: jest.fn().mockResolvedValue({}),
  };
  const preview = {
    effectsOf: jest
      .fn()
      .mockResolvedValue(accountId ? { [accountId]: 50_000_000 } : {}),
    effectsOfTransaction: jest.fn().mockResolvedValue({ savings: 50_000_000 }),
    accountsPreview: jest.fn().mockResolvedValue([]),
    plain: (p: object) => ({
      accounts: [],
      budgets: [],
      accountIds: [],
      days: [],
      warnings: [],
      ...p,
    }),
  };
  const handler = new LoanProposalsService(
    prisma as unknown as PrismaService,
    {
      getUserId: jest.fn().mockResolvedValue('user_1'),
    } as unknown as CurrentUserService,
    loans as unknown as LoansService,
    preview as unknown as PreviewService,
  );
  return { handler, loans, preview };
}

const input = (overrides: Record<string, unknown> = {}) => ({
  loanId: 'loan_1',
  amount: 500_000,
  paidAt: '2026-11-03',
  note: null,
  reason: 'r',
  ...overrides,
});

describe('LoanProposalsService', () => {
  it('un abono entra a la cuenta del préstamo como LOAN_REPAYMENT, nunca como ingreso', async () => {
    const { handler, preview, loans } = setup();

    const prepared = await handler.prepareFromTool(
      'propose_loan_repayment',
      input(),
    );

    expect(preview.effectsOf).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'LOAN_REPAYMENT',
        amount: 500_000,
        accountId: 'savings',
      }),
    );
    expect(prepared.payload).toEqual({
      loanId: 'loan_1',
      body: { amount: 500_000, paidAt: '2026-11-03T17:00:00.000Z' },
    });
    expect(prepared.preview.changes).toEqual([
      { field: 'remainingAmount', before: 3_000_000, after: 2_500_000 },
    ]);
    expect(loans.addRepayment).not.toHaveBeenCalled();
  });

  it.each([
    [input({ amount: 3_000_001 }), /cannot be larger/],
    [input({ paidAt: '2026-06-01' }), /before the loan date/],
    [input({ loanId: 'ghost' }), /not found/],
    [input({ amount: -1 }), /positive/],
  ])('rechaza %o', async (body, message) => {
    const { handler } = setup();

    await expect(
      handler.prepareFromTool('propose_loan_repayment', body),
    ).rejects.toThrow(message);
  });

  it('aplica, encuentra el abono nuevo y lo deshace con su DELETE', async () => {
    const { handler, loans } = setup();
    const prepared = await handler.prepareFromTool(
      'propose_loan_repayment',
      input(),
    );

    const applied = await handler.apply(prepared);

    expect(applied).toMatchObject({
      targetId: 'rep_new',
      inverse: {
        op: 'REMOVE_REPAYMENT',
        loanId: 'loan_1',
        repaymentId: 'rep_new',
      },
      effects: { savings: 50_000_000 },
    });
    await expect(
      handler.revert({ ...prepared, ...applied }),
    ).resolves.toMatchObject({ ok: true });
    expect(loans.removeRepayment).toHaveBeenCalledWith('loan_1', 'rep_new');

    loans.removeRepayment.mockRejectedValueOnce(new NotFoundException('gone'));
    await expect(
      handler.revert({ ...prepared, ...applied }),
    ).resolves.toMatchObject({ ok: true });
    loans.removeRepayment.mockRejectedValueOnce(new ConflictException('nope'));
    await expect(handler.revert({ ...prepared, ...applied })).resolves.toEqual({
      ok: false,
      conflict: 'nope',
    });
  });
});
