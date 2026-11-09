import { NotFoundException } from '@nestjs/common';
import { Category, Prisma, TransactionType } from '@prisma/client';
import type { CurrentUserService } from '@common/services/current-user.service';
import type { AccountsService } from '@modules/accounts/accounts.service';
import type { ITransactionResponse } from '@modules/expenses/interfaces/transaction-response.interface';
import type { TransactionsService } from '@modules/expenses/transactions.service';
import type { PrismaService } from '@modules/prisma/prisma.service';
import { ProposalInvalidError } from './lib/dto-validation';
import {
  MovementProposalsService,
  ProposalRejectedError,
} from './movement-proposals.service';

// Synthetic data only.
const ANCHOR = new Date('2026-11-01T05:00:00Z');
const D = (n: number) => new Prisma.Decimal(n);
const ACCOUNTS = [
  {
    id: 'savings',
    name: 'Ahorros',
    type: 'SAVINGS_ACCOUNT',
    initialBalanceDate: ANCHOR,
    balance: 5_000_000,
  },
  {
    id: 'visa',
    name: 'TC VISA',
    type: 'CREDIT_CARD',
    initialBalanceDate: ANCHOR,
    balance: -2_000_000,
  },
];

function txn(
  overrides: Partial<ITransactionResponse> = {},
): ITransactionResponse {
  return {
    id: 'tx_1',
    amount: 80_000,
    type: TransactionType.EXPENSE,
    category: Category.FOOD,
    description: 'Mercado',
    tags: [],
    accountId: 'savings',
    account: null,
    toAccountId: null,
    toAccount: null,
    recurringExpenseId: null,
    loanId: null,
    installmentPlanId: null,
    installmentNumber: null,
    transactionDate: '2026-11-05T17:00:00.000Z',
    periodId: 'p1',
    monthYear: '2026-11',
    budgetPeriod: null,
    createdAt: '2026-11-05T17:00:00.000Z',
    updatedAt: '2026-11-05T18:00:00.000Z',
    ...overrides,
  };
}

function setup(existing: ITransactionResponse | null = txn()) {
  const prisma = {
    account: {
      findMany: jest.fn(({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(ACCOUNTS.filter((a) => where.id.in.includes(a.id))),
      ),
    },
    financialPeriod: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ id: 'p1', label: '29 oct – en curso' }),
    },
    budget: {
      findUnique: jest.fn().mockResolvedValue({
        limitAmount: D(500_000),
        spentAmount: D(450_000),
      }),
    },
  };
  const accounts = {
    computeCurrentBalance: jest.fn((account: { balance: number }) =>
      Promise.resolve(D(account.balance)),
    ),
  };
  // What the database holds; `create`/`update` answer with an older `updatedAt`
  // (the period is assigned after the row is written), `findOne` has the real one.
  const stored = new Map<string, ITransactionResponse>();
  if (existing) stored.set(existing.id, existing);
  const transactions = {
    findOne: jest.fn((id: string) => {
      const row = stored.get(id);
      return row
        ? Promise.resolve(row)
        : Promise.reject(new NotFoundException('gone'));
    }),
    create: jest.fn((dto: Record<string, unknown>) => {
      const row = txn({
        ...(dto as object),
        id: 'tx_new',
        updatedAt: '2026-11-08T10:00:00.000Z',
      });
      stored.set('tx_new', { ...row, updatedAt: '2026-11-08T10:00:01.000Z' });
      return Promise.resolve(row);
    }),
    update: jest.fn((id: string, dto: Record<string, unknown>) => {
      const row = txn({
        ...(existing ?? {}),
        ...(dto as object),
        id,
        updatedAt: '2026-11-08T11:00:00.000Z',
      });
      stored.set(id, { ...row, updatedAt: '2026-11-08T11:00:01.000Z' });
      return Promise.resolve(row);
    }),
    remove: jest.fn().mockResolvedValue(undefined),
  };
  const service = new MovementProposalsService(
    prisma as unknown as PrismaService,
    {
      getUserId: jest.fn().mockResolvedValue('user_1'),
    } as unknown as CurrentUserService,
    accounts as unknown as AccountsService,
    transactions as unknown as TransactionsService,
  );
  return { service, prisma, transactions };
}

const create = (overrides: Record<string, unknown> = {}) => ({
  type: TransactionType.EXPENSE,
  amount: 100_000,
  category: Category.FOOD,
  description: 'Almuerzo',
  accountId: 'savings',
  transactionDate: '2026-11-07',
  recurringExpenseId: null,
  tags: null,
  ...overrides,
});

describe('prepare — crear', () => {
  it('valida con el DTO y devuelve el efecto en saldo y presupuesto, sin escribir', async () => {
    const { service, transactions } = setup();

    const prepared = await service.prepareCreate(create());

    expect(prepared.kind).toBe('CREATE_TRANSACTION');
    expect(prepared.payload).toMatchObject({
      type: 'EXPENSE',
      amount: 100_000,
      category: 'FOOD',
      accountId: 'savings',
      transactionDate: '2026-11-07T17:00:00.000Z',
    });
    expect(prepared.payload).not.toHaveProperty('tags');
    expect(prepared.preview.accounts).toEqual([
      {
        id: 'savings',
        name: 'Ahorros',
        type: 'SAVINGS_ACCOUNT',
        balanceBefore: 5_000_000,
        balanceAfter: 4_900_000,
        delta: -100_000,
        movesBalance: true,
      },
    ]);
    // 450.000 spent + 100.000 over a 500.000 limit.
    expect(prepared.preview.budgets).toEqual([
      {
        periodId: 'p1',
        periodLabel: '29 oct – en curso',
        category: 'FOOD',
        limit: 500_000,
        spent: 450_000,
        spentAfter: 550_000,
        overLimitAfter: true,
      },
    ]);
    expect(prepared.preview.days).toEqual(['2026-11-07']);
    expect(transactions.create).not.toHaveBeenCalled();
  });

  it('avisa si el movimiento es anterior al ancla: no mueve el saldo', async () => {
    const { service } = setup();

    const prepared = await service.prepareCreate(
      create({ transactionDate: '2026-10-20' }),
    );

    expect(prepared.preview.accounts[0]).toMatchObject({
      movesBalance: false,
      delta: 0,
    });
    expect(prepared.preview.warnings[0]).toMatch(/before the anchor/);
  });

  it.each([
    [
      create({ type: 'TRANSFER' }),
      ProposalRejectedError,
      /type must be one of/,
    ],
    [
      create({ type: 'FINANCED_PURCHASE' }),
      ProposalRejectedError,
      /type must be one of/,
    ],
    [create({ category: null }), ProposalRejectedError, /category is required/],
    [create({ amount: -5 }), ProposalInvalidError, /positive/],
    [
      create({ accountId: 'ghost' }),
      ProposalRejectedError,
      /Account ghost not found/,
    ],
    [create({ transactionDate: 'ayer' }), ProposalRejectedError, /YYYY-MM-DD/],
  ])('rechaza %o', async (input, error, message) => {
    const { service } = setup();

    const run = service.prepareCreate(input);

    await expect(run).rejects.toThrow(error);
    await expect(run).rejects.toThrow(message);
  });
});

describe('prepare — transferir', () => {
  it('un pago de tarjeta resta del origen y sube el saldo de la tarjeta', async () => {
    const { service } = setup();

    const prepared = await service.prepareTransfer({
      fromAccountId: 'savings',
      toAccountId: 'visa',
      amount: 838_675,
      description: 'Pago VISA',
      transactionDate: '2026-11-07',
    });

    expect(prepared.kind).toBe('CREATE_TRANSFER');
    expect(prepared.payload).toMatchObject({
      type: 'TRANSFER',
      accountId: 'savings',
      toAccountId: 'visa',
    });
    expect(prepared.preview.accounts.map((a) => [a.id, a.delta])).toEqual([
      ['savings', -838_675],
      ['visa', 838_675],
    ]);
    expect(prepared.preview.budgets).toEqual([]);
  });

  it('exige dos cuentas distintas', async () => {
    const { service } = setup();

    await expect(
      service.prepareTransfer({
        fromAccountId: 'savings',
        toAccountId: 'savings',
        amount: 1,
        description: null,
        transactionDate: null,
      }),
    ).rejects.toThrow(/two different accounts/);
  });
});

describe('prepare — editar y borrar', () => {
  it('editar un monto: el efecto es la diferencia y guarda la versión que vio', async () => {
    const { service } = setup();

    const prepared = await service.prepareUpdate('tx_1', { amount: 120_000 });

    expect(prepared.payload).toEqual({
      targetId: 'tx_1',
      changes: { amount: 120_000 },
    });
    expect(prepared.preview.accounts[0]).toMatchObject({
      delta: -40_000,
      balanceAfter: 4_960_000,
    });
    expect(prepared.preview.budgets[0]).toMatchObject({
      spent: 450_000,
      spentAfter: 490_000,
    });
    expect(prepared.before?.amount).toBe(80_000);
    expect(prepared.targetUpdatedAt).toEqual(
      new Date('2026-11-05T18:00:00.000Z'),
    );
  });

  it('borrar devuelve el saldo y descuenta el gasto', async () => {
    const { service } = setup();

    const prepared = await service.prepareDelete('tx_1');

    expect(prepared.preview.accounts[0]).toMatchObject({ delta: 80_000 });
    expect(prepared.preview.budgets[0]).toMatchObject({ spentAfter: 370_000 });
  });

  it('desvincular un gasto fijo manda null al servicio', async () => {
    const { service } = setup(txn({ recurringExpenseId: 're_1' }));

    const prepared = await service.prepareUpdate('tx_1', {
      unlinkRecurringExpense: true,
    });

    expect(prepared.payload).toEqual({
      targetId: 'tx_1',
      changes: { recurringExpenseId: null },
    });
  });

  it.each([
    [
      'un movimiento de préstamo',
      txn({ loanId: 'loan_1', type: TransactionType.LOAN_GIVEN }),
      /Loan movements/,
    ],
    [
      'una cuota de un plan',
      txn({ installmentPlanId: 'plan_1', installmentNumber: 2 }),
      /Installment/,
    ],
  ])('no deja tocar %s', async (_name, row, message) => {
    const { service } = setup(row);

    await expect(service.prepareUpdate('tx_1', { amount: 1 })).rejects.toThrow(
      message,
    );
    await expect(service.prepareDelete('tx_1')).rejects.toThrow(message);
  });

  it('sin cambios o con un movimiento que no existe', async () => {
    const { service } = setup();

    await expect(service.prepareUpdate('tx_1', {})).rejects.toThrow(
      /nothing to change/,
    );
    await expect(service.prepareDelete('nope')).rejects.toThrow(/not found/);
  });

  it('toAccountId solo en transferencias', async () => {
    const { service } = setup();

    await expect(
      service.prepareUpdate('tx_1', { toAccountId: 'visa' }),
    ).rejects.toThrow(/only applies to transfers/);
  });
});

describe('apply y revert (por TransactionsService)', () => {
  it('crear: llama al servicio, guarda la inversa y el efecto real', async () => {
    const { service, transactions } = setup();
    const prepared = await service.prepareCreate(create());

    const result = await service.apply({ ...prepared, targetId: null });

    expect(transactions.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 100_000, accountId: 'savings' }),
    );
    expect(result).toMatchObject({
      targetId: 'tx_new',
      inverse: { op: 'REMOVE', id: 'tx_new' },
      effects: { savings: -10_000_000 },
    });
    // The stored version, not the stale one `create` answered with.
    expect(result.targetUpdatedAt).toEqual(
      new Date('2026-11-08T10:00:01.000Z'),
    );
  });

  it('editar y borrar guardan cómo volver', async () => {
    const { service, transactions } = setup();
    const update = await service.prepareUpdate('tx_1', { amount: 120_000 });
    const remove = await service.prepareDelete('tx_1');

    const updated = await service.apply(update);
    const removed = await service.apply(remove);

    expect(transactions.update).toHaveBeenCalledWith(
      'tx_1',
      expect.objectContaining({ amount: 120_000 }),
    );
    expect(updated.inverse).toMatchObject({
      op: 'RESTORE',
      id: 'tx_1',
      fields: { amount: 80_000, category: 'FOOD' },
    });
    expect(transactions.remove).toHaveBeenCalledWith('tx_1');
    expect(removed.inverse).toMatchObject({
      op: 'RECREATE',
      snapshot: { id: 'tx_1', amount: 80_000 },
    });
    expect(removed.effects).toEqual({ savings: 8_000_000 });
  });

  it('deshacer una creación: borra si nadie la tocó', async () => {
    const { service, transactions } = setup(
      txn({ id: 'tx_new', updatedAt: '2026-11-08T10:00:00.000Z' }),
    );

    const result = await service.revert({
      targetId: 'tx_new',
      targetUpdatedAt: new Date('2026-11-08T10:00:00.000Z'),
      inverse: { op: 'REMOVE', id: 'tx_new' },
    });

    expect(result.ok).toBe(true);
    expect(transactions.remove).toHaveBeenCalledWith('tx_new');
  });

  it('deshacer con el movimiento editado después: conflicto y no toca nada', async () => {
    const { service, transactions } = setup(
      txn({ id: 'tx_new', updatedAt: '2026-11-08T12:00:00.000Z' }),
    );

    const result = await service.revert({
      targetId: 'tx_new',
      targetUpdatedAt: new Date('2026-11-08T10:00:00.000Z'),
      inverse: { op: 'REMOVE', id: 'tx_new' },
    });

    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toMatch(/edited after/);
    expect(transactions.remove).not.toHaveBeenCalled();
  });

  it('un movimiento que ya no existe cuenta como deshecho (404)', async () => {
    const { service, transactions } = setup(null);

    const result = await service.revert({
      targetId: 'tx_new',
      targetUpdatedAt: new Date(),
      inverse: { op: 'REMOVE', id: 'tx_new' },
    });

    expect(result.ok).toBe(true);
    expect(transactions.remove).not.toHaveBeenCalled();
  });

  it('deshacer una edición restaura los valores anteriores; deshacer un borrado lo recrea', async () => {
    const { service, transactions } = setup(
      txn({ updatedAt: '2026-11-08T11:00:00.000Z' }),
    );
    const fields = { amount: 80_000, category: 'FOOD', description: 'Mercado' };

    const restored = await service.revert({
      targetId: 'tx_1',
      targetUpdatedAt: new Date('2026-11-08T11:00:00.000Z'),
      inverse: { op: 'RESTORE', id: 'tx_1', fields },
    });
    const recreated = await service.revert({
      targetId: 'tx_1',
      targetUpdatedAt: new Date('2026-11-05T18:00:00.000Z'),
      inverse: { op: 'RECREATE', snapshot: txn() },
    });

    expect(transactions.update).toHaveBeenCalledWith('tx_1', fields);
    expect(restored.ok).toBe(true);
    expect(transactions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 80_000,
        type: 'EXPENSE',
        transactionDate: '2026-11-05T17:00:00.000Z',
      }),
    );
    expect(recreated).toMatchObject({ ok: true, targetId: 'tx_new' });
  });

  it('sin inversa guardada no se puede deshacer', async () => {
    const { service } = setup();

    await expect(
      service.revert({ targetId: null, targetUpdatedAt: null, inverse: null }),
    ).resolves.toMatchObject({ ok: false });
  });
});
