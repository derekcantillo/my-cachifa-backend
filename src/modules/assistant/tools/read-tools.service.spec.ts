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
      expect(tool.name).toMatch(/^(get|list|search)_/);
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
