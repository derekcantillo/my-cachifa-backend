import { ApiError } from './api';
import type { BackupCheck } from './backup';
import { CreatedLogWriter, type CreatedLog } from './log';
import {
  buildLots,
  expectedAfterLot,
  matchMovements,
  parseMovementsFile,
  runMovements,
  toPlannedMovement,
  type ExistingTransaction,
  type ImportMovement,
  type MovementsDeps,
  type MovementsFile,
} from './movements';
import { toCents } from './util';

/** Synthetic data only: nothing here comes from the real import files. */

const ACCOUNT = 'acc_savings';
const VISA = 'acc_visa';
const OPTIONS = { accountId: ACCOUNT, visaId: VISA };

const row = (
  overrides: Partial<ImportMovement> & Pick<ImportMovement, 'id'>,
): ImportMovement => ({
  date: '2026-10-10',
  amount: '10000.00',
  bankDescription: 'COMPRA SINTETICA',
  reference: 'R1',
  type: 'EXPENSE',
  category: 'FOOD',
  description: 'Mercado',
  hold: false,
  holdReason: null,
  from: null,
  to: null,
  ...overrides,
});

const existing = (
  overrides: Partial<ExistingTransaction> & Pick<ExistingTransaction, 'id'>,
): ExistingTransaction => ({
  type: 'EXPENSE',
  amount: 10_000,
  transactionDate: '2026-10-10T17:00:00.000Z',
  accountId: ACCOUNT,
  toAccountId: null,
  ...overrides,
});

describe('parseMovementsFile', () => {
  it('lists every problem at once', () => {
    expect(() =>
      parseMovementsFile({
        meta: { anchor: { date: '31/10/2026', balance: 'x' } },
        movements: [
          row({ id: 'a', amount: '-5' }),
          row({ id: 'a' }),
          row({ id: 'b', type: 'SAVING' }),
          row({ id: 'c', category: null }),
          // Held rows are not checked beyond date and amount.
          row({ id: 'd', type: 'TRANSFER', category: null, hold: true }),
        ],
      }),
    ).toThrow(
      /meta\.anchor[\s\S]*amount must be > 0[\s\S]*repeated id[\s\S]*type SAVING[\s\S]*category is required/,
    );
  });
});

describe('toPlannedMovement', () => {
  it('keeps amount, type, category and description, and stores the day at noon Bogotá', () => {
    expect(
      toPlannedMovement(
        row({
          id: 'a',
          amount: '1650000.00',
          category: 'HOUSING',
          description: ' Arriendo ',
        }),
        OPTIONS,
      ),
    ).toMatchObject({
      direction: 'out',
      cents: 165_000_000,
      signedCents: -165_000_000,
      body: {
        amount: 1_650_000,
        type: 'EXPENSE',
        category: 'HOUSING',
        description: 'Arriendo',
        accountId: ACCOUNT,
        transactionDate: '2026-10-10T17:00:00.000Z',
      },
    });
  });

  it('a payment to the VISA is a TRANSFER from the account to --visa-id, without category', () => {
    const planned = toPlannedMovement(
      row({
        id: 't',
        type: 'TRANSFER',
        category: null,
        to: 'TC VISA Bancolombia',
        from: 'Ahorros',
      }),
      OPTIONS,
    );
    expect(planned.body).toEqual({
      amount: 10_000,
      type: 'TRANSFER',
      description: 'Mercado',
      accountId: ACCOUNT,
      toAccountId: VISA,
      transactionDate: '2026-10-10T17:00:00.000Z',
    });
    expect(planned.signedCents).toBe(-1_000_000);
  });

  it('refuses any other transfer (it has to be held)', () => {
    expect(() =>
      toPlannedMovement(
        row({ id: 't', type: 'TRANSFER', category: null, to: 'Nequi' }),
        OPTIONS,
      ),
    ).toThrow(/mark it hold/);
  });

  it('an income adds up', () => {
    expect(
      toPlannedMovement(
        row({ id: 's', type: 'INCOME', category: 'SALARY' }),
        OPTIONS,
      ).signedCents,
    ).toBe(1_000_000);
  });
});

describe('matchMovements', () => {
  const plan = (rows: ImportMovement[]) =>
    rows.map((item) => toPlannedMovement(item, OPTIONS));

  it('pairs same direction and amount within ±1 day; everything else is new', () => {
    const result = matchMovements(
      plan([
        row({ id: 'same-day' }),
        row({ id: 'next-day', date: '2026-10-11', amount: '20000' }),
        row({ id: 'too-far', date: '2026-10-15', amount: '30000' }),
        row({
          id: 'other-direction',
          type: 'INCOME',
          category: 'OTHER',
          amount: '40000',
        }),
      ]),
      [
        existing({ id: 'tx1' }),
        existing({
          id: 'tx2',
          amount: 20_000,
          transactionDate: '2026-10-10T20:00:00.000Z',
        }),
        existing({
          id: 'tx3',
          amount: 30_000,
          transactionDate: '2026-10-13T17:00:00.000Z',
        }),
        existing({ id: 'tx4', amount: 40_000 }),
        // Another account's movement never matches.
        existing({ id: 'tx5', accountId: 'other' }),
      ],
      ACCOUNT,
    );

    expect(
      result.existing.map(({ planned, transaction }) => [
        planned.source.id,
        transaction.id,
      ]),
    ).toEqual([
      ['same-day', 'tx1'],
      ['next-day', 'tx2'],
    ]);
    // In date order.
    expect(result.fresh.map((item) => item.source.id)).toEqual([
      'other-direction',
      'too-far',
    ]);
    expect(result.ambiguous).toEqual([]);
  });

  it('is 1 to 1: two identical charges pair with two identical rows, a third row is new', () => {
    const result = matchMovements(
      plan([row({ id: 'a' }), row({ id: 'b' }), row({ id: 'c' })]),
      [existing({ id: 'tx1' }), existing({ id: 'tx2' })],
      ACCOUNT,
    );

    expect(result.existing.map(({ transaction }) => transaction.id)).toEqual([
      'tx1',
      'tx2',
    ]);
    expect(result.fresh.map((item) => item.source.id)).toEqual(['c']);
  });

  it('two equally close candidates on different days are ambiguous', () => {
    const result = matchMovements(
      plan([row({ id: 'a', date: '2026-10-11' })]),
      [
        existing({ id: 'before', transactionDate: '2026-10-10T17:00:00.000Z' }),
        existing({ id: 'after', transactionDate: '2026-10-12T17:00:00.000Z' }),
      ],
      ACCOUNT,
    );

    expect(
      result.ambiguous.map(({ candidates }) =>
        candidates.map((item) => item.id),
      ),
    ).toEqual([['before', 'after']]);
  });

  it('a transfer into the account counts as money in', () => {
    const result = matchMovements(
      plan([row({ id: 'in', type: 'INCOME', category: 'OTHER' })]),
      [
        existing({
          id: 'tx',
          type: 'TRANSFER',
          accountId: 'nequi',
          toAccountId: ACCOUNT,
        }),
      ],
      ACCOUNT,
    );

    expect(result.existing).toHaveLength(1);
  });
});

describe('lots', () => {
  const planned = [
    row({ id: 'x2', date: '2026-10-02' }),
    row({
      id: 'salary',
      date: '2026-10-29',
      type: 'INCOME',
      category: 'SALARY',
      amount: '5000000',
    }),
    row({ id: 'x1', date: '2026-10-01' }),
    row({ id: 'post', date: '2026-11-02', amount: '7000' }),
  ].map((item) => toPlannedMovement(item, OPTIONS));

  it('salary first, then by date in lots of the given size', () => {
    expect(
      buildLots(planned, 2).map((lot) =>
        lot.rows.map((item) => item.source.id),
      ),
    ).toEqual([['salary'], ['x1', 'x2'], ['post']]);
  });

  it('rows up to the anchor day do not move the expected balance; later ones do', () => {
    const [salary, preAnchor, postAnchor] = buildLots(planned, 2);

    expect(expectedAfterLot(100_000, salary, '2026-10-31')).toBe(100_000);
    expect(expectedAfterLot(100_000, preAnchor, '2026-10-31')).toBe(100_000);
    expect(expectedAfterLot(100_000, postAnchor, '2026-10-31')).toBe(
      100_000 - 700_000,
    );
  });
});

// ─── runMovements against an in-memory API ────────────────────────────────────

const ANCHOR_DAY = '2026-10-31';
const ANCHOR_INSTANT = '2026-11-01T05:00:00.000Z';

/**
 * Just enough backend: one period, the account anchored at the end of
 * 2026-10-31 (its balance only counts movements from 1/11 00:00 Bogotá), and
 * transactions that can be created. `leak` makes the balance wrongly count the
 * anchor day, to see the lot check stop.
 */
function fakeApi(
  options: { anchored?: boolean; leak?: boolean; startBalance?: number } = {},
) {
  const anchored = options.anchored ?? true;
  const anchorAmount = options.startBalance ?? 1_000_000;
  const transactions: (ExistingTransaction & {
    body: Record<string, unknown>;
  })[] = [];
  const countsFrom = options.leak ? '2026-10-31T05:00:00.000Z' : ANCHOR_INSTANT;
  const balance = () =>
    transactions
      .filter((tx) => tx.transactionDate >= countsFrom)
      .reduce((sum, tx) => {
        if (tx.toAccountId === ACCOUNT) return sum + tx.amount;
        if (tx.accountId !== ACCOUNT) return sum;
        return tx.type === 'INCOME' ? sum + tx.amount : sum - tx.amount;
      }, anchorAmount);
  const posts: string[] = [];

  const api = {
    get: jest.fn((path: string): Promise<unknown> => {
      if (path === '/accounts') {
        return Promise.resolve([
          {
            id: ACCOUNT,
            name: 'Ahorros sintética',
            type: 'SAVINGS_ACCOUNT',
            currentBalance: balance(),
            initialBalance: anchorAmount,
            initialBalanceDate: anchored
              ? ANCHOR_INSTANT
              : '2026-09-18T10:00:00.000Z',
          },
        ]);
      }
      if (path.endsWith('/balance-adjustments')) {
        return Promise.resolve(
          anchored
            ? [
                {
                  id: 'adj',
                  reason: 'STATEMENT',
                  newAmount: anchorAmount,
                  newDate: ANCHOR_INSTANT,
                  statementDate: ANCHOR_DAY,
                  revertedById: null,
                },
              ]
            : [],
        );
      }
      if (path === '/financial-periods') {
        return Promise.resolve([
          {
            id: 'p1',
            label: '29 sep – en curso',
            startDate: '2026-09-29T05:00:00.000Z',
            endDate: null,
          },
        ]);
      }
      if (path.startsWith('/transactions?'))
        return Promise.resolve(
          transactions.map((tx) => ({
            id: tx.id,
            type: tx.type,
            amount: tx.amount,
            transactionDate: tx.transactionDate,
            accountId: tx.accountId,
            toAccountId: tx.toAccountId,
          })),
        );
      if (path.startsWith('/period-ledger')) {
        return Promise.resolve({
          income: 0,
          expenses: 0,
          openingBalance: 0,
          closingBalance: 0,
        });
      }
      return Promise.reject(
        new ApiError(404, { message: 'not found' }, 'GET', path),
      );
    }),
    post: jest.fn(
      (path: string, body: Record<string, unknown>): Promise<unknown> => {
        posts.push(String(body.description));
        const tx = {
          id: `tx_${transactions.length + 1}`,
          type: String(body.type),
          amount: Number(body.amount),
          transactionDate: String(body.transactionDate),
          accountId: String(body.accountId),
          toAccountId: (body.toAccountId as string | undefined) ?? null,
          body,
        };
        transactions.push(tx);
        return Promise.resolve({ id: tx.id });
      },
    ),
  };
  return { api, transactions, posts, balance };
}

function file(
  rows: ImportMovement[],
  expectedBalance3Nov?: number,
): MovementsFile {
  return {
    meta: {
      anchor: { date: ANCHOR_DAY, balance: 1_000_000 },
      expectedBalance3Nov,
    },
    movements: rows,
  };
}

const ROWS: ImportMovement[] = [
  row({ id: 'r1', date: '2026-10-01', amount: '50000' }),
  row({ id: 'r2', date: '2026-10-05', amount: '20000' }),
  row({
    id: 'salary',
    date: '2026-10-29',
    type: 'INCOME',
    category: 'SALARY',
    amount: '5000000',
    description: 'Salario',
  }),
  row({
    id: 'visa',
    date: '2026-10-04',
    type: 'TRANSFER',
    category: null,
    to: 'TC VISA Bancolombia',
    amount: '300000',
  }),
  row({ id: 'r3', date: '2026-10-31', amount: '15000' }),
  row({ id: 'post1', date: '2026-11-01', amount: '40000' }),
  row({
    id: 'post2',
    date: '2026-11-03',
    amount: '10000',
    type: 'INCOME',
    category: 'OTHER',
  }),
  row({
    id: 'held',
    date: '2026-10-22',
    amount: '450000',
    hold: true,
    holdReason: 'Nequi',
  }),
];

function deps(
  fake: ReturnType<typeof fakeApi>,
  overrides: { backup?: BackupCheck; answer?: string } = {},
) {
  const lines: string[] = [];
  const saved: CreatedLog[] = [];
  return {
    lines,
    saved,
    deps: {
      api: fake.api as unknown as MovementsDeps['api'],
      out: (line: string) => lines.push(line),
      ask: jest.fn().mockResolvedValue(overrides.answer ?? 'aplicar'),
      checkBackup: () =>
        overrides.backup ?? {
          ok: true as const,
          verified: true,
          file: '/backups/x.sql.gz',
        },
      log: () =>
        new CreatedLogWriter(
          '/import/created-2026-11-05.json',
          '/import/x.json',
          (_path, log) => saved.push(structuredClone(log)),
          () => ({ source: '', entries: [] }),
        ),
    },
  };
}

describe('runMovements', () => {
  it('dry-run writes nothing, lists held rows and the expected final balance', async () => {
    const fake = fakeApi();
    const { deps: d, lines } = deps(fake);

    const code = await runMovements(
      {
        ...OPTIONS,
        file: file(ROWS, 1_000_000 - 40_000 + 10_000),
        apply: false,
      },
      d,
    );

    expect(code).toBe(0);
    expect(fake.api.post).not.toHaveBeenCalled();
    expect(lines.join('\n')).toMatch(/retenida .*Mercado .*Nequi/);
    expect(lines.join('\n')).toMatch(
      /nuevas: 7 · ya existentes: 0 · ambiguas: 0/,
    );
    expect(lines.join('\n')).toMatch(/meta\.expectedBalance3Nov .* ✓/);
  });

  it('stops before anything if the account is not anchored to the file anchor', async () => {
    const fake = fakeApi({ anchored: false });
    const { deps: d, lines } = deps(fake);

    expect(
      await runMovements({ ...OPTIONS, file: file(ROWS), apply: true }, d),
    ).toBe(1);
    expect(fake.api.post).not.toHaveBeenCalled();
    expect(lines.join('\n')).toMatch(/no está anclada .*statement-balance/s);
  });

  it('apply: salary first, then by date; lots up to the anchor keep the balance, the last one lands on the expected value', async () => {
    const fake = fakeApi();
    const { deps: d, lines, saved } = deps(fake);

    const code = await runMovements(
      { ...OPTIONS, file: file(ROWS, 970_000), apply: true },
      d,
    );

    expect(code).toBe(0);
    expect(fake.posts[0]).toBe('Salario');
    expect(
      fake.transactions.map((tx) => tx.transactionDate.slice(0, 10)),
    ).toEqual([
      '2026-10-29',
      '2026-10-01',
      '2026-10-04',
      '2026-10-05',
      '2026-10-31',
      '2026-11-01',
      '2026-11-03',
    ]);
    expect(fake.balance()).toBe(970_000);
    expect(lines.join('\n')).toMatch(
      /Saldo final .*\n.*expectedBalance3Nov .* ✓/,
    );
    // Every id is logged with the bank description and reference.
    expect(saved[saved.length - 1]?.entries).toHaveLength(7);
    expect(saved[saved.length - 1]?.entries[0]).toMatchObject({
      kind: 'transaction',
      id: 'tx_1',
      sourceId: 'salary',
      bankDescription: 'COMPRA SINTETICA',
      reference: 'R1',
    });
  });

  it('is idempotent: a second run finds everything and creates nothing', async () => {
    const fake = fakeApi();
    await runMovements(
      { ...OPTIONS, file: file(ROWS), apply: true },
      deps(fake).deps,
    );
    fake.api.post.mockClear();
    const { deps: d, lines } = deps(fake);

    const code = await runMovements(
      { ...OPTIONS, file: file(ROWS), apply: true },
      d,
    );

    expect(code).toBe(0);
    expect(fake.api.post).not.toHaveBeenCalled();
    expect(lines.join('\n')).toMatch(/nuevas: 0 · ya existentes: 7/);
    expect(lines.join('\n')).toMatch(/Todo ya existe/);
  });

  it('stops at the first lot whose balance does not add up (a pre-anchor lot that moved it)', async () => {
    const fake = fakeApi({ leak: true });
    const { deps: d, lines } = deps(fake);

    const code = await runMovements(
      { ...OPTIONS, file: file(ROWS), apply: true },
      d,
    );

    expect(code).toBe(3);
    // The salary (29/10) is outside the leak; the next lot holds the 31/10 row, which
    // wrongly moved the balance, and the run stops there.
    expect(lines.join('\n')).toMatch(/✓ lote 1: 1 creadas/);
    expect(lines.join('\n')).toMatch(
      /✗ Lote 2: el saldo quedó en .* y debía quedar en/,
    );
    expect(lines.join('\n')).toMatch(/catchup rollback lo deshace/);
  });

  it("apply needs today's backup and the written confirmation", async () => {
    const noBackup = fakeApi();
    const first = deps(noBackup, {
      backup: { ok: false, reason: 'No backup from 2026-11-05' },
    });
    expect(
      await runMovements(
        { ...OPTIONS, file: file(ROWS), apply: true },
        first.deps,
      ),
    ).toBe(1);
    expect(first.lines.join('\n')).toMatch(/No backup/);

    const refused = fakeApi();
    const second = deps(refused, { answer: 'si' });
    expect(
      await runMovements(
        { ...OPTIONS, file: file(ROWS), apply: true },
        second.deps,
      ),
    ).toBe(1);
    expect(refused.api.post).not.toHaveBeenCalled();
  });

  it('does not apply while there are ambiguous rows', async () => {
    const fake = fakeApi();
    await fake.api.post('/transactions', {
      type: 'EXPENSE',
      amount: 50000,
      transactionDate: '2026-10-09T17:00:00.000Z',
      accountId: ACCOUNT,
      description: 'a',
    });
    await fake.api.post('/transactions', {
      type: 'EXPENSE',
      amount: 50000,
      transactionDate: '2026-10-11T17:00:00.000Z',
      accountId: ACCOUNT,
      description: 'b',
    });
    fake.api.post.mockClear();
    const { deps: d } = deps(fake);

    const code = await runMovements(
      {
        ...OPTIONS,
        file: file([row({ id: 'mid', date: '2026-10-10', amount: '50000' })]),
        apply: true,
      },
      d,
    );

    expect(code).toBe(2);
    expect(fake.api.post).not.toHaveBeenCalled();
  });
});

describe('toCents', () => {
  it.each([
    ['1650000.00', 165_000_000],
    ['14059869.59', 1_405_986_959],
    ['5', 500],
    ['0.5', 50],
  ])('%s → %d', (value, cents) => {
    expect(toCents(value)).toBe(cents);
  });

  it('numbers are rounded to the cent', () => {
    expect(toCents(14_059_869.59)).toBe(1_405_986_959);
  });
});
