import type { BackupCheck } from './backup';
import { CreatedLogWriter } from './log';
import {
  checkPlan,
  findExisting,
  parsePlansFile,
  runPlans,
  toCreatePlanBody,
  type ImportPlan,
  type PlansDeps,
  type PlansFile,
} from './plans';

/** Synthetic plans: nothing here comes from the real import files. */

const CYCLE = { statementDay: 31, paymentDueDay: 17 };
const CUT = '2026-10-31';

const plan = (overrides: Partial<ImportPlan> = {}): ImportPlan => ({
  kind: 'LEGACY',
  description: 'Bicicleta',
  category: 'PERSONAL',
  principal: 1_200_000,
  installmentCount: 12,
  monthlyRate: 2,
  startDate: '2026-05-10',
  firstStatementDate: '2026-05-31',
  billedBeforeTracking: 5,
  recognizeInstallments: true,
  // Cut of May = 1, …, October = 6: 6 × 100.000 billed.
  bankCurrentInstallment: 6,
  bankRemainingBalance: 600_000,
  ...overrides,
});

describe('checkPlan', () => {
  it('matches the statement as of its cut date', () => {
    expect(checkPlan(plan(), CYCLE, CUT)).toMatchObject({
      installmentAmount: 100_000,
      currentInstallment: 6,
      remainingPrincipal: 600_000,
      ok: true,
    });
  });

  it('accepts one peso of bank rounding, not two', () => {
    expect(
      checkPlan(plan({ bankRemainingBalance: 599_999 }), CYCLE, CUT).ok,
    ).toBe(true);
    expect(
      checkPlan(plan({ bankRemainingBalance: 599_998 }), CYCLE, CUT),
    ).toMatchObject({ ok: false });
    expect(
      checkPlan(plan({ bankRemainingBalance: 599_998 }), CYCLE, CUT).problem,
    ).toMatch(/saldo .* banco dice/);
  });

  it("flags a plan whose calendar does not reach the bank's installment", () => {
    expect(
      checkPlan(plan({ firstStatementDate: '2026-06-30' }), CYCLE, CUT),
    ).toMatchObject({ ok: false, currentInstallment: 5 });
    expect(
      checkPlan(plan({ firstStatementDate: '2026-06-30' }), CYCLE, CUT).problem,
    ).toMatch(/va en la 5\/12 y el banco dice 6/);
  });

  it('without firstStatementDate, uses the first cut from the purchase (like the backend)', () => {
    const { firstStatementDate: _omit, ...rest } = plan();
    void _omit;
    expect(checkPlan(rest, CYCLE, CUT).currentInstallment).toBe(6);
  });

  it('the last installment absorbs the rounding', () => {
    const check = checkPlan(
      plan({
        principal: 93_900,
        installmentCount: 36,
        bankCurrentInstallment: 6,
        bankRemainingBalance: 93_900 - 6 * 2_608.33,
      }),
      CYCLE,
      CUT,
    );
    expect(check).toMatchObject({ installmentAmount: 2_608.33, ok: true });
  });
});

describe('parsePlansFile and duplicates', () => {
  it('requires the bank figures to compare against', () => {
    expect(() =>
      parsePlansFile({
        anchorCutDate: CUT,
        plans: [{ ...plan(), bankRemainingBalance: undefined }],
      }),
    ).toThrow(/bankRemainingBalance is required/);
  });

  it('same description, principal and start date is the same plan', () => {
    const existing = [
      {
        id: 'p1',
        description: 'Bicicleta',
        principal: 1_200_000,
        startDate: '2026-05-10',
      },
    ];
    expect(findExisting(plan(), existing)?.id).toBe('p1');
    expect(
      findExisting(plan({ startDate: '2026-05-11' }), existing),
    ).toBeUndefined();
  });

  it('sends only the fields the API takes', () => {
    expect(toCreatePlanBody(plan(), 'visa')).toEqual({
      accountId: 'visa',
      kind: 'LEGACY',
      description: 'Bicicleta',
      category: 'PERSONAL',
      principal: 1_200_000,
      installmentCount: 12,
      monthlyRate: 2,
      startDate: '2026-05-10',
      firstStatementDate: '2026-05-31',
      billedBeforeTracking: 5,
      recognizeInstallments: true,
    });
  });
});

describe('runPlans', () => {
  function setup(
    existingPlans: {
      id: string;
      description: string;
      principal: number;
      startDate: string;
    }[] = [],
  ) {
    const created: unknown[] = [];
    const lines: string[] = [];
    const api = {
      get: jest.fn((path: string) => {
        if (path === '/accounts') {
          return Promise.resolve([
            {
              id: 'visa',
              name: 'TC sintética',
              type: 'CREDIT_CARD',
              creditCard: {
                ...CYCLE,
                nextStatementDate: '2026-11-30',
                remainingInstallmentPrincipal: created.length * 600_000,
              },
            },
          ]);
        }
        if (path.startsWith('/installment-plans?'))
          return Promise.resolve(existingPlans);
        if (path === '/installment-plans/pending') return Promise.resolve([]);
        return Promise.reject(new Error(path));
      }),
      post: jest.fn((_path: string, body: unknown) => {
        created.push(body);
        return Promise.resolve({ id: `plan_${created.length}` });
      }),
    };
    const deps: PlansDeps = {
      api: api as unknown as PlansDeps['api'],
      out: (line) => lines.push(line),
      ask: jest.fn().mockResolvedValue('aplicar'),
      checkBackup: (): BackupCheck => ({
        ok: true,
        verified: true,
        file: '/b.sql.gz',
      }),
      log: () =>
        new CreatedLogWriter(
          '/import/created.json',
          '/import/p.json',
          () => undefined,
          () => ({ source: '', entries: [] }),
        ),
      todayKey: '2026-11-05',
    };
    return { api, deps, lines, created };
  }
  const file = (plans: ImportPlan[]): PlansFile => ({
    anchorCutDate: CUT,
    plans,
  });

  it('never applies if one plan disagrees with the statement', async () => {
    const { api, deps, lines } = setup();

    const code = await runPlans(
      {
        file: file([
          plan(),
          plan({ description: 'Mal', bankRemainingBalance: 1 }),
        ]),
        cardId: 'visa',
        apply: true,
      },
      deps,
    );

    expect(code).toBe(2);
    expect(api.post).not.toHaveBeenCalled();
    expect(lines.join('\n')).toMatch(/no cuadran con el extracto/);
  });

  it('creates what is missing, skips duplicates and checks the card total', async () => {
    const { api, deps, lines } = setup();
    const plans = [plan(), plan({ description: 'Otra' })];

    expect(
      await runPlans({ file: file(plans), cardId: 'visa', apply: true }, deps),
    ).toBe(0);
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(lines.join('\n')).toMatch(
      /remainingInstallmentPrincipal .*1\.200\.000,00 .*✓/,
    );
  });

  it('does not create a plan twice', async () => {
    const { api, deps, lines } = setup([
      {
        id: 'p1',
        description: 'Bicicleta',
        principal: 1_200_000,
        startDate: '2026-05-10',
      },
    ]);

    await runPlans({ file: file([plan()]), cardId: 'visa', apply: true }, deps);

    expect(api.post).not.toHaveBeenCalled();
    expect(lines.join('\n')).toMatch(/ya existe: p1/);
  });

  it('dry-run creates nothing', async () => {
    const { api, deps } = setup();

    expect(
      await runPlans(
        { file: file([plan()]), cardId: 'visa', apply: false },
        deps,
      ),
    ).toBe(0);
    expect(api.post).not.toHaveBeenCalled();
  });
});
