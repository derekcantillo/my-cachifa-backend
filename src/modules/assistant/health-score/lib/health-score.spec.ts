import {
  CURVES,
  LATE_PAYMENT_CAP,
  METRICS,
  bandFor,
  computeHealthScore,
  savingsCurve,
  scoreOnCurve,
  type HealthCardInput,
  type HealthPeriodInput,
  type HealthScoreInput,
  type MetricKey,
} from './health-score';

// Synthetic figures only.
function period(overrides: Partial<HealthPeriodInput> = {}): HealthPeriodInput {
  return {
    id: 'p1',
    label: '29 sep 2026 – 28 oct 2026',
    income: 10_000_000,
    expenses: 7_000_000,
    expenseRows: 40,
    debtPayments: 1_000_000,
    budgetLimit: 5_000_000,
    budgetOverspend: 0,
    categoriesOver: 0,
    feesAndInterest: 0,
    ...overrides,
  };
}

function card(overrides: Partial<HealthCardInput> = {}): HealthCardInput {
  return {
    id: 'card',
    name: 'Tarjeta A',
    configured: true,
    debt: 1_000_000,
    creditLimit: 10_000_000,
    overLimit: 0,
    ...overrides,
  };
}

function input(overrides: Partial<HealthScoreInput> = {}): HealthScoreInput {
  return {
    periods: [period({ id: 'p1' }), period({ id: 'p2' }), period({ id: 'p3' })],
    targetSavingsPercentage: 30,
    liquidBalance: 22_000_000,
    goalsSavings: 0,
    cards: [],
    latePayment: null,
    ...overrides,
  };
}

const metric = (
  score: ReturnType<typeof computeHealthScore>,
  key: MetricKey,
) => {
  const found = score.metrics.find((item) => item.key === key);
  if (!found) throw new Error(`no ${key}`);
  return found;
};

describe('scoreOnCurve', () => {
  it.each([
    // [curve, value, expected]
    ['DEBT_TO_INCOME', 5, 100],
    ['DEBT_TO_INCOME', 10, 100],
    ['DEBT_TO_INCOME', 15, 85],
    ['DEBT_TO_INCOME', 20, 70],
    ['DEBT_TO_INCOME', 36, 30],
    ['DEBT_TO_INCOME', 43, 15],
    ['DEBT_TO_INCOME', 50, 0],
    ['DEBT_TO_INCOME', 80, 0],
    ['CREDIT_USE', 10, 100],
    ['CREDIT_USE', 30, 80],
    ['CREDIT_USE', 40, 65],
    ['CREDIT_USE', 50, 50],
    ['CREDIT_USE', 90, 15],
    ['CREDIT_USE', 100, 0],
    ['CREDIT_USE', 105.6, 0],
    ['CUSHION_MONTHS', -2, 0],
    ['CUSHION_MONTHS', 0, 0],
    ['CUSHION_MONTHS', 1, 30],
    ['CUSHION_MONTHS', 2, 50],
    ['CUSHION_MONTHS', 3, 70],
    ['CUSHION_MONTHS', 6, 100],
    ['CUSHION_MONTHS', 12, 100],
    ['BUDGET_COMPLIANCE', 100, 100],
    ['BUDGET_COMPLIANCE', 90, 70],
    ['BUDGET_COMPLIANCE', 75, 30],
    ['BUDGET_COMPLIANCE', 50, 0],
    ['BUDGET_COMPLIANCE', 20, 0],
    ['FEES_AND_INTEREST', 0, 100],
    ['FEES_AND_INTEREST', 2, 70],
    ['FEES_AND_INTEREST', 5, 30],
    ['FEES_AND_INTEREST', 10, 0],
  ] as const)('%s en %d → %d', (key, value, expected) => {
    expect(scoreOnCurve(CURVES[key], value)).toBeCloseTo(expected, 6);
  });

  it.each([
    [30, 30, 100],
    [30, 45, 100],
    [30, 15, 60],
    [30, 0, 20],
    [30, 22.5, 80],
    [10, 10, 100],
    [10, 5, 60],
  ])('ahorro con meta %d: %d %% → %d', (target, value, expected) => {
    expect(scoreOnCurve(savingsCurve(target), value)).toBeCloseTo(expected, 6);
  });

  it('los pesos suman 100', () => {
    expect(
      Object.values(METRICS).reduce((total, spec) => total + spec.weight, 0),
    ).toBe(100);
  });
});

describe('bandFor', () => {
  it.each([
    [100, 'SOLID', 'Sólido'],
    [80, 'SOLID', 'Sólido'],
    [79, 'STABLE', 'Estable'],
    [60, 'STABLE', 'Estable'],
    [59, 'FRAGILE', 'Frágil'],
    [40, 'FRAGILE', 'Frágil'],
    [39, 'AT_RISK', 'En riesgo'],
    [0, 'AT_RISK', 'En riesgo'],
  ])('%d → %s', (score, band, label) => {
    expect(bandFor(score)).toEqual({ band, label });
  });
});

describe('computeHealthScore', () => {
  it('calcula cada métrica con las cifras de la ventana', () => {
    const result = computeHealthScore(
      input({
        cards: [card({ debt: 3_000_000, creditLimit: 10_000_000 })],
        periods: [
          period({ id: 'p1', budgetOverspend: 500_000, categoriesOver: 2 }),
          period({ id: 'p2', feesAndInterest: 150_000 }),
          period({ id: 'p3', feesAndInterest: 150_000 }),
        ],
      }),
    );

    // (30M − 21M) / 30M = 30 % → 100
    expect(metric(result, 'SAVINGS_RATE')).toMatchObject({
      status: 'OK',
      value: 30,
      score: 100,
    });
    // 1M / 10M = 10 % → 100
    expect(metric(result, 'DEBT_TO_INCOME')).toMatchObject({
      value: 10,
      score: 100,
    });
    // 3M / 10M = 30 % → 80
    expect(metric(result, 'CREDIT_USE')).toMatchObject({
      value: 30,
      score: 80,
    });
    // (22M − 3M) / 7M = 2,71 months → 64
    expect(metric(result, 'CUSHION_MONTHS')).toMatchObject({
      value: 2.7,
      score: 64,
    });
    // 1 − 0,5M / 15M = 96,7 % → 90
    expect(metric(result, 'BUDGET_COMPLIANCE')).toMatchObject({
      value: 96.7,
      score: 90,
    });
    // 0,3M / 30M = 1 % → 85
    expect(metric(result, 'FEES_AND_INTEREST')).toMatchObject({
      value: 1,
      score: 85,
    });
    // (100·25 + 100·20 + 80·15 + 64·20 + 90·10 + 85·10) / 100 = 87,3
    expect(result.score).toBe(87);
    expect(result).toMatchObject({
      band: 'SOLID',
      bandLabel: 'Sólido',
      confidencePct: 100,
    });
    expect(metric(result, 'CREDIT_USE').sentence).toBe(
      'Usas el 30 % del cupo de tus tarjetas: debes 3.000.000 con un cupo de 10.000.000.',
    );
  });

  it('el ahorro negativo puntúa 0', () => {
    const result = computeHealthScore(
      input({ periods: [period({ income: 5_000_000, expenses: 6_000_000 })] }),
    );

    expect(metric(result, 'SAVINGS_RATE')).toMatchObject({
      value: -20,
      score: 0,
    });
    expect(metric(result, 'SAVINGS_RATE').sentence).toContain(
      'Gastaste más de lo que ingresó',
    );
  });

  it('caso G.1 #20: un período sin datos, una tarjeta sin configurar y sobrecupo', () => {
    const result = computeHealthScore(
      input({
        periods: [
          period({ id: 'p1' }),
          period({ id: 'p2', expenseRows: 0, expenses: 0 }),
          period({ id: 'p3' }),
        ],
        cards: [
          card({
            id: 'visa',
            name: 'Visa de prueba',
            debt: 4_600_000,
            creditLimit: 4_300_000,
            overLimit: 300_000,
          }),
          card({
            id: 'other',
            name: 'Tarjeta sin cupo',
            configured: false,
            debt: null,
            creditLimit: null,
            overLimit: null,
          }),
        ],
      }),
    );

    expect(result.window.periodsWithData).toBe(2);
    expect(result.window.periods.map((p) => p.hasData)).toEqual([
      true,
      false,
      true,
    ]);
    // The unconfigured card leaves credit use and the cushion without data…
    expect(metric(result, 'CREDIT_USE')).toMatchObject({
      status: 'INSUFFICIENT_DATA',
      score: null,
    });
    expect(metric(result, 'CREDIT_USE').reason).toContain('Tarjeta sin cupo');
    expect(metric(result, 'CUSHION_MONTHS').status).toBe('INSUFFICIENT_DATA');
    // …fees too: there is card debt and nothing tagged.
    expect(metric(result, 'FEES_AND_INTEREST').status).toBe(
      'INSUFFICIENT_DATA',
    );
    // …so the weights left (25 + 20 + 10) are spread and confidence drops.
    expect(result.confidencePct).toBe(55);
    // (100·25 + 100·20 + 100·10) / 55 = 100
    expect(result.score).toBe(100);
    expect(result.info.overLimitCards).toEqual([
      { id: 'visa', name: 'Visa de prueba', overLimit: 300_000 },
    ]);
    expect(result.explanation.missing).toHaveLength(3);
    expect(result.explanation.footer).toBe(
      'Calculado con 2 período(s) cerrado(s); confianza 55 %.',
    );
  });

  it('con sobrecupo y todas las tarjetas configuradas, el uso del cupo puntúa 0', () => {
    const result = computeHealthScore(
      input({
        cards: [
          card({ debt: 4_539_024, creditLimit: 4_300_000, overLimit: 239_024 }),
        ],
      }),
    );

    expect(metric(result, 'CREDIT_USE')).toMatchObject({
      value: 105.6,
      score: 0,
    });
  });

  it('sin períodos cerrados no hay nota', () => {
    const result = computeHealthScore(input({ periods: [] }));

    expect(result.score).toBeNull();
    expect(result.band).toBeNull();
    // Only credit use (no cards = 0 %) has data.
    expect(result.confidencePct).toBe(15);
    expect(metric(result, 'SAVINGS_RATE').reason).toBe(
      'Todavía no hay un período cerrado (de salario a salario).',
    );
  });

  it('la mora deja la nota en 49 como máximo', () => {
    const clean = computeHealthScore(input());
    const late = computeHealthScore(input({ latePayment: true }));

    expect(clean.score).toBeGreaterThan(LATE_PAYMENT_CAP);
    expect(late.score).toBe(LATE_PAYMENT_CAP);
    expect(late.band).toBe('FRAGILE');
    expect(late.penalties[0]).toMatchObject({ applied: true, status: 'OK' });
    expect(clean.penalties[0]).toMatchObject({
      applied: false,
      status: 'INSUFFICIENT_DATA',
    });
  });

  it('nombra la métrica que más resta y cuánto subiría la nota', () => {
    const result = computeHealthScore(
      input({
        periods: [period({ debtPayments: 4_000_000 })], // 40 % → 21
        liquidBalance: 70_000_000, // 10 months → 100
      }),
    );

    expect(metric(result, 'DEBT_TO_INCOME')).toMatchObject({
      value: 40,
      score: 21,
      nextStep: { targetValue: 36 },
    });
    const drag = result.explanation.biggestDrag;
    expect(drag?.key).toBe('DEBT_TO_INCOME');
    expect(drag?.sentence).toMatch(
      /^Deuda sobre ingreso es lo que más resta\. Si llega a 36 %, la nota sube \d+ puntos\.$/,
    );
    expect(drag?.scoreGain).toBeGreaterThan(0);
    expect(result.explanation.goingWell).toHaveLength(1);
  });

  it('el colchón muestra también el dato sin las metas', () => {
    const result = computeHealthScore(
      input({ liquidBalance: 21_000_000, goalsSavings: 7_000_000 }),
    );

    expect(metric(result, 'CUSHION_MONTHS').value).toBe(3);
    expect(result.info.cushionWithoutGoalsMonths).toBe(2);
  });
});
