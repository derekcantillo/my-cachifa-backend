import { TransactionType } from '@prisma/client';
import type { ITransactionResponse } from '@modules/expenses/interfaces/transaction-response.interface';
import type { TransactionsService } from '@modules/expenses/transactions.service';
import {
  MAX_RANGE_DAYS,
  MAX_ROWS,
  READ_TOOLS,
  ReadToolsService,
  ToolInputError,
} from './read-tools.service';

function row(i: number, overrides: Partial<ITransactionResponse> = {}) {
  return {
    id: `tx_${i}`,
    amount: 1_000 * i,
    type: TransactionType.EXPENSE,
    category: 'FOOD',
    description: `Compra ${i}`,
    tags: [],
    accountId: 'acc',
    account: { name: 'Ahorros' },
    toAccountId: null,
    toAccount: null,
    recurringExpenseId: null,
    installmentNumber: null,
    transactionDate: '2026-10-05T17:00:00.000Z',
    ...overrides,
  } as unknown as ITransactionResponse;
}

function setup(rows: ITransactionResponse[]) {
  const transactions = {
    findInRange: jest.fn().mockResolvedValue(rows),
  };
  const unused = {} as never;
  const service = new ReadToolsService(
    unused,
    unused,
    unused,
    unused,
    unused,
    unused,
    unused,
    unused,
    unused,
    transactions as unknown as TransactionsService,
    unused,
    unused,
    unused,
    unused,
    unused,
  );
  return { service, transactions };
}

const search = (overrides: Record<string, unknown> = {}) => ({
  from: '2026-10-01',
  to: '2026-10-31',
  accountId: null,
  type: null,
  category: null,
  text: null,
  minAmount: null,
  ...overrides,
});

describe('READ_TOOLS', () => {
  it('esquemas estrictos, ordenados y sin herramientas que escriban', () => {
    const names = READ_TOOLS.map((tool) => tool.name);
    expect(names).toEqual([...names].sort());
    for (const tool of READ_TOOLS) {
      expect(tool.strict).toBe(true);
      expect(tool.input_schema.additionalProperties).toBe(false);
      expect([...(tool.input_schema.required ?? [])].sort()).toEqual(
        Object.keys(tool.input_schema.properties ?? {}).sort(),
      );
      expect(tool.name).toMatch(/^(get|list|search|read)_/);
    }
  });
});

describe('ReadToolsService — search_transactions', () => {
  it('filtra en memoria y devuelve filas compactas con fecha de Bogotá', async () => {
    const { service, transactions } = setup([
      row(1, { description: 'Almuerzo' }),
      row(2, { type: TransactionType.INCOME }),
      row(300, { description: 'Mercado' }),
    ]);

    const output = await service.execute(
      'search_transactions',
      search({ accountId: 'acc', type: 'EXPENSE', minAmount: 1_000 }),
    );

    expect(transactions.findInRange).toHaveBeenCalledWith(
      '2026-10-01',
      '2026-10-31',
      'acc',
    );
    expect(output).toEqual({
      result: {
        total: 2,
        truncated: false,
        rows: [
          expect.objectContaining({
            id: 'tx_1',
            date: '2026-10-05',
            amount: 1_000,
          }),
          expect.objectContaining({ id: 'tx_300', description: 'Mercado' }),
        ],
      },
      scope: { rows: 2 },
    });
  });

  it(`corta en ${MAX_ROWS} filas y lo dice`, async () => {
    const { service } = setup(
      Array.from({ length: MAX_ROWS + 5 }, (_, i) => row(i)),
    );

    const output = await service.execute('search_transactions', search());

    expect(output.result).toMatchObject({
      total: MAX_ROWS + 5,
      truncated: true,
    });
    expect((output.result as { rows: unknown[] }).rows).toHaveLength(MAX_ROWS);
  });

  it.each([
    [
      { from: '2026-08-01', to: '2026-11-01' },
      `the maximum is ${MAX_RANGE_DAYS}`,
    ],
    [{ from: '2026-10-31', to: '2026-10-01' }, 'from cannot be after to'],
    [{ from: '1/10/2026' }, 'valid YYYY-MM-DD'],
    [{ type: 'PAYMENT' }, 'type must be one of'],
    [{ minAmount: '5' }, 'minAmount must be a number'],
  ])('rechaza %o', async (overrides, message) => {
    const { service, transactions } = setup([]);

    const run = service.execute('search_transactions', search(overrides));

    await expect(run).rejects.toThrow(ToolInputError);
    await expect(run).rejects.toThrow(message);
    expect(transactions.findInRange).not.toHaveBeenCalled();
  });

  it('una herramienta desconocida es un error de entrada', async () => {
    const { service } = setup([]);

    await expect(service.execute('delete_everything', {})).rejects.toThrow(
      ToolInputError,
    );
  });
});

describe('ReadToolsService — nunca crea un período', () => {
  const OPEN = {
    id: 'p_open',
    label: '29 oct – en curso',
    startDate: new Date('2026-10-29T05:00:00Z'),
    endDate: null,
  };
  const CLOSED = {
    id: 'p_closed',
    label: '29 sep – 28 oct',
    startDate: new Date('2026-09-29T05:00:00Z'),
    endDate: new Date('2026-10-29T05:00:00Z'),
  };

  function periodsSetup(current: typeof OPEN | typeof CLOSED | null) {
    const periods = {
      findCurrentReadOnly: jest.fn().mockResolvedValue(current),
      findOwnedPeriod: jest.fn().mockResolvedValue(CLOSED),
      // Would create the starting period: must never be called.
      findCurrent: jest.fn(),
      getCurrentPeriod: jest.fn(),
      resolvePeriod: jest.fn(),
    };
    const prisma = {
      periodLedger: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const none = { findAll: jest.fn().mockResolvedValue([]) };
    const service = new ReadToolsService(
      prisma as never,
      { getUserId: jest.fn().mockResolvedValue('user_1') } as never,
      none as never, // accounts
      {
        getNetWorth: jest.fn().mockResolvedValue({
          netWorth: 0,
          totals: {},
          liabilities: {},
          assets: { receivables: 0 },
          info: {},
        }),
      } as never,
      periods as never,
      { findAll: jest.fn().mockResolvedValue([]) } as never, // budgets
      { getDistribution: jest.fn().mockResolvedValue([]) } as never,
      { findPending: jest.fn().mockResolvedValue([]) } as never, // recurring
      { findPending: jest.fn().mockResolvedValue([]) } as never, // plans
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    return { service, periods };
  }

  it('get_overview: sin período abierto muestra el último cerrado', async () => {
    const { service, periods } = periodsSetup(CLOSED);

    const output = await service.execute('get_overview', {});

    expect(
      (output.result as { currentPeriod: { id: string } }).currentPeriod.id,
    ).toBe('p_closed');
    expect(periods.findCurrent).not.toHaveBeenCalled();
    expect(periods.getCurrentPeriod).not.toHaveBeenCalled();
  });

  it('get_overview: sin ningún período devuelve null en vez de crear uno', async () => {
    const { service, periods } = periodsSetup(null);

    const output = await service.execute('get_overview', {});

    expect(
      (output.result as { currentPeriod: unknown }).currentPeriod,
    ).toBeNull();
    expect(periods.findCurrent).not.toHaveBeenCalled();
  });

  it('get_period_summary: sin períodos da un error claro y no crea nada', async () => {
    const { service, periods } = periodsSetup(null);

    const run = service.execute('get_period_summary', { periodId: null });

    await expect(run).rejects.toThrow(ToolInputError);
    await expect(run).rejects.toThrow('There is no financial period yet');
    expect(periods.resolvePeriod).not.toHaveBeenCalled();
    expect(periods.getCurrentPeriod).not.toHaveBeenCalled();
  });

  it('get_period_summary: sin id usa el abierto, o el último cerrado', async () => {
    const { service, periods } = periodsSetup(OPEN);

    const output = await service.execute('get_period_summary', {
      periodId: null,
    });

    expect(
      (output.result as { period: { id: string; open: boolean } }).period,
    ).toMatchObject({ id: 'p_open', open: true });
    expect(periods.findOwnedPeriod).not.toHaveBeenCalled();
  });

  it('get_period_summary: con id solo lo busca (404 si no es suyo)', async () => {
    const { service, periods } = periodsSetup(OPEN);

    const output = await service.execute('get_period_summary', {
      periodId: 'p_closed',
    });

    expect(periods.findOwnedPeriod).toHaveBeenCalledWith(
      expect.anything(),
      'user_1',
      'p_closed',
    );
    expect((output.result as { period: { id: string } }).period.id).toBe(
      'p_closed',
    );
  });
});
