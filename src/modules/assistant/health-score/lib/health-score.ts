import { formatCop, formatDecimal, formatPct, round } from '../../lib/format';

/**
 * Financial "thermometer" (docs/design-ai-assistant.md, section D). Pure
 * functions: the service gathers the figures, this file scores them. The model
 * never computes any of this; at most it rewords the sentences.
 */

export type MetricKey =
  | 'SAVINGS_RATE'
  | 'DEBT_TO_INCOME'
  | 'CREDIT_USE'
  | 'CUSHION_MONTHS'
  | 'BUDGET_COMPLIANCE'
  | 'FEES_AND_INTEREST';

export type MetricStatus = 'OK' | 'INSUFFICIENT_DATA';
export type Band = 'SOLID' | 'STABLE' | 'FRAGILE' | 'AT_RISK';

/** One closed period (salary to salary) of the window. Amounts in COP. */
export interface HealthPeriodInput {
  id: string;
  label: string;
  /** `period_ledgers.income`. */
  income: number;
  /** `period_ledgers.expenses` (EXPENSE + DEBT_PAYMENT, recognized installments included). */
  expenses: number;
  /** EXPENSE/DEBT_PAYMENT rows in the period: 0 means "nothing recorded". */
  expenseRows: number;
  /** Installment principal + estimated interest due in the period, plus active DEBT fixed expenses. */
  debtPayments: number;
  /** Σ budget limits of the period. */
  budgetLimit: number;
  /** Σ max(0, spent − limit) over its budgets. */
  budgetOverspend: number;
  /** Categories whose spending went over their limit. */
  categoriesOver: number;
  /** EXPENSE tagged `interes` or `cuota-manejo`. */
  feesAndInterest: number;
}

export interface HealthCardInput {
  id: string;
  name: string;
  /** Has a credit limit: its balance has a reliable sign. */
  configured: boolean;
  debt: number | null;
  creditLimit: number | null;
  overLimit: number | null;
}

export interface HealthScoreInput {
  /** Closed periods of the window, oldest first (up to 3). */
  periods: HealthPeriodInput[];
  /** % of income Derek aims to save (`users.target_savings_percentage`). */
  targetSavingsPercentage: number;
  /** Σ current balance of the accounts that are not credit cards. */
  liquidBalance: number;
  /** Σ `goals.current_amount`: money set aside inside those accounts. */
  goalsSavings: number;
  cards: HealthCardInput[];
  /**
   * A card paid below its minimum after the due date. `null` = unknown: the
   * minimum payment is not stored yet (it arrives with statements, phase 3).
   */
  latePayment: boolean | null;
}

export interface HealthMetric {
  key: MetricKey;
  label: string;
  weight: number;
  status: MetricStatus;
  /** Why there is no score (`INSUFFICIENT_DATA`), in Spanish. */
  reason: string | null;
  /** % for every metric except `CUSHION_MONTHS` (months). */
  value: number | null;
  unit: 'PCT' | 'MONTHS';
  /** 0-100. */
  score: number | null;
  /** Template sentence with the figures already formatted. */
  sentence: string | null;
  /** The raw figures behind the value. */
  facts: Record<string, number>;
  /** The next threshold and how many points of the total score it is worth. */
  nextStep: { targetValue: number; scoreGain: number } | null;
}

export interface HealthScore {
  /** 0-100, `null` when no metric has data. */
  score: number | null;
  band: Band | null;
  bandLabel: string | null;
  /** % of the total weight that had data. */
  confidencePct: number;
  window: {
    periods: { id: string; label: string; hasData: boolean }[];
    periodsWithData: number;
  };
  metrics: HealthMetric[];
  penalties: {
    key: 'LATE_PAYMENT';
    status: MetricStatus;
    applied: boolean;
    reason: string | null;
  }[];
  info: {
    overLimitCards: { id: string; name: string; overLimit: number }[];
    /** Cushion if goal savings are not spendable. */
    cushionWithoutGoalsMonths: number | null;
    goalsSavings: number;
  };
  explanation: {
    biggestDrag: { key: MetricKey; sentence: string; scoreGain: number } | null;
    goingWell: string[];
    footer: string;
    missing: string[];
  };
}

/** `[value, score]` pairs, sorted by value. Scores in between are linear. */
type Curve = readonly (readonly [number, number])[];

interface MetricSpec {
  label: string;
  weight: number;
  unit: 'PCT' | 'MONTHS';
  higherIsBetter: boolean;
}

/** Weights and thresholds of D.2/D.3: a starting point to calibrate (J.12). */
export const METRICS: Record<MetricKey, MetricSpec> = {
  SAVINGS_RATE: {
    label: 'Tasa de ahorro',
    weight: 25,
    unit: 'PCT',
    higherIsBetter: true,
  },
  DEBT_TO_INCOME: {
    label: 'Deuda sobre ingreso',
    weight: 20,
    unit: 'PCT',
    higherIsBetter: false,
  },
  CREDIT_USE: {
    label: 'Uso del cupo',
    weight: 15,
    unit: 'PCT',
    higherIsBetter: false,
  },
  CUSHION_MONTHS: {
    label: 'Meses de colchón',
    weight: 20,
    unit: 'MONTHS',
    higherIsBetter: true,
  },
  BUDGET_COMPLIANCE: {
    label: 'Cumplimiento del presupuesto',
    weight: 10,
    unit: 'PCT',
    higherIsBetter: true,
  },
  FEES_AND_INTEREST: {
    label: 'Intereses y cargos',
    weight: 10,
    unit: 'PCT',
    higherIsBetter: false,
  },
};

export const CURVES: Record<Exclude<MetricKey, 'SAVINGS_RATE'>, Curve> = {
  DEBT_TO_INCOME: [
    [10, 100],
    [20, 70],
    [36, 30],
    [50, 0],
  ],
  CREDIT_USE: [
    [10, 100],
    [30, 80],
    [50, 50],
    [90, 15],
    [100, 0],
  ],
  CUSHION_MONTHS: [
    [0, 0],
    [1, 30],
    [3, 70],
    [6, 100],
  ],
  BUDGET_COMPLIANCE: [
    [50, 0],
    [75, 30],
    [90, 70],
    [100, 100],
  ],
  FEES_AND_INTEREST: [
    [0, 100],
    [2, 70],
    [5, 30],
    [10, 0],
  ],
};

/** Savings rate: ≥ target → 100 · 15 % → 60 · 0 % → 20 · below 0 → 0. */
export function savingsCurve(targetPct: number): Curve {
  if (targetPct <= 15) {
    return [
      [0, 20],
      [targetPct, 100],
    ];
  }
  return [
    [0, 20],
    [15, 60],
    [targetPct, 100],
  ];
}

export const BANDS: readonly { min: number; band: Band; label: string }[] = [
  { min: 80, band: 'SOLID', label: 'Sólido' },
  { min: 60, band: 'STABLE', label: 'Estable' },
  { min: 40, band: 'FRAGILE', label: 'Frágil' },
  { min: 0, band: 'AT_RISK', label: 'En riesgo' },
];

/** With a late payment, the total stays at most here. */
export const LATE_PAYMENT_CAP = 49;

/** Linear between points, clamped at both ends. */
export function scoreOnCurve(curve: Curve, value: number): number {
  const first = curve[0];
  const last = curve[curve.length - 1];
  if (!first || !last) return 0;
  if (value <= first[0]) return first[1];
  if (value >= last[0]) return last[1];
  for (let i = 1; i < curve.length; i++) {
    const [x1, y1] = curve[i - 1];
    const [x2, y2] = curve[i];
    if (value <= x2) return y1 + ((value - x1) / (x2 - x1)) * (y2 - y1);
  }
  return last[1];
}

export function bandFor(score: number): { band: Band; label: string } {
  const found =
    BANDS.find(({ min }) => score >= min) ?? BANDS[BANDS.length - 1];
  return { band: found.band, label: found.label };
}

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

interface Draft {
  key: MetricKey;
  value: number | null;
  reason: string | null;
  sentence: string | null;
  facts: Record<string, number>;
  curve: Curve;
  /** Savings below 0 is 0 regardless of the curve. */
  floorBelowZero?: boolean;
}

function unitText(key: MetricKey, value: number): string {
  return METRICS[key].unit === 'MONTHS'
    ? `${formatDecimal(value)} meses`
    : formatPct(value);
}

function metricScore(draft: Draft): number | null {
  if (draft.value === null) return null;
  if (draft.floorBelowZero && draft.value < 0) return 0;
  return Math.round(scoreOnCurve(draft.curve, draft.value));
}

export function computeHealthScore(input: HealthScoreInput): HealthScore {
  const usable = input.periods.filter((period) => period.expenseRows > 0);
  const n = usable.length;
  const income = sum(usable.map((p) => p.income));
  const expenses = sum(usable.map((p) => p.expenses));
  const avgIncome = n ? income / n : 0;
  const avgExpenses = n ? expenses / n : 0;
  const noPeriods =
    input.periods.length === 0
      ? 'Todavía no hay un período cerrado (de salario a salario).'
      : 'Ningún período cerrado de la ventana tiene gastos registrados.';

  const configured = input.cards.filter((card) => card.configured);
  const unconfigured = input.cards.filter((card) => !card.configured);
  const cardDebt = sum(configured.map((card) => card.debt ?? 0));
  const cardLimit = sum(configured.map((card) => card.creditLimit ?? 0));
  const unconfiguredReason = unconfigured.length
    ? `Sin cupo configurado: ${unconfigured.map((c) => c.name).join(', ')}. Su deuda no se conoce.`
    : null;

  const drafts: Draft[] = [];

  // 1. Savings rate.
  {
    const target = input.targetSavingsPercentage;
    const value = n && income > 0 ? ((income - expenses) / income) * 100 : null;
    drafts.push({
      key: 'SAVINGS_RATE',
      value,
      reason:
        value === null
          ? n
            ? 'No hay ingresos registrados en la ventana.'
            : noPeriods
          : null,
      sentence:
        value === null
          ? null
          : value >= 0
            ? `Ahorraste el ${formatPct(value)} de tus ingresos en ${n} período(s): ingresaron ${formatCop(income)} y gastaste ${formatCop(expenses)}. Tu meta es ${formatPct(target)}.`
            : `Gastaste más de lo que ingresó en ${n} período(s): ingresaron ${formatCop(income)} y gastaste ${formatCop(expenses)}.`,
      facts: { income, expenses, targetPct: target, periods: n },
      curve: savingsCurve(target),
      floorBelowZero: true,
    });
  }

  // 2. Debt payments over income.
  {
    const debt = n ? sum(usable.map((p) => p.debtPayments)) / n : 0;
    const value = n && avgIncome > 0 ? (debt / avgIncome) * 100 : null;
    drafts.push({
      key: 'DEBT_TO_INCOME',
      value,
      reason:
        value === null
          ? n
            ? 'No hay ingresos registrados.'
            : noPeriods
          : null,
      sentence:
        value === null
          ? null
          : `Tus pagos de deuda (cuotas de capital, interés estimado y gastos fijos de deuda) son el ${formatPct(value)} de tu ingreso: ${formatCop(debt)} de ${formatCop(avgIncome)} por período, en promedio.`,
      facts: { avgDebtPayments: debt, avgIncome },
      curve: CURVES.DEBT_TO_INCOME,
    });
  }

  // 3. Credit use (snapshot).
  {
    let value: number | null = null;
    let reason: string | null = null;
    if (unconfiguredReason) {
      reason = unconfiguredReason;
    } else if (configured.length === 0) {
      value = 0;
    } else if (cardLimit > 0) {
      value = (cardDebt / cardLimit) * 100;
    } else {
      reason = 'Las tarjetas configuradas tienen cupo 0.';
    }
    drafts.push({
      key: 'CREDIT_USE',
      value,
      reason,
      sentence:
        value === null
          ? null
          : configured.length === 0
            ? 'No tienes tarjetas de crédito registradas.'
            : `Usas el ${formatPct(value)} del cupo de tus tarjetas: debes ${formatCop(cardDebt)} con un cupo de ${formatCop(cardLimit)}.`,
      facts: { cardDebt, cardLimit },
      curve: CURVES.CREDIT_USE,
    });
  }

  // 4. Months of cushion (snapshot over the average spending of the window).
  let cushionWithoutGoals: number | null = null;
  {
    let value: number | null = null;
    let reason: string | null = null;
    if (!n) reason = noPeriods;
    else if (avgExpenses <= 0) reason = 'No hay gastos en la ventana.';
    else if (unconfiguredReason) reason = unconfiguredReason;
    else {
      value = (input.liquidBalance - cardDebt) / avgExpenses;
      cushionWithoutGoals = round(
        (input.liquidBalance - input.goalsSavings - cardDebt) / avgExpenses,
        1,
      );
    }
    drafts.push({
      key: 'CUSHION_MONTHS',
      value,
      reason,
      sentence:
        value === null
          ? null
          : `Tu colchón alcanza para ${formatDecimal(value)} meses de gasto: tienes ${formatCop(input.liquidBalance)} en cuentas, debes ${formatCop(cardDebt)} en tarjetas y gastas ${formatCop(avgExpenses)} por período. Sin contar lo apartado para metas (${formatCop(input.goalsSavings)}), serían ${formatDecimal(cushionWithoutGoals ?? 0)} meses.`,
      facts: {
        liquidBalance: input.liquidBalance,
        cardDebt,
        avgExpenses,
        goalsSavings: input.goalsSavings,
      },
      curve: CURVES.CUSHION_MONTHS,
    });
  }

  // 5. Budget compliance.
  {
    const limit = sum(usable.map((p) => p.budgetLimit));
    const over = sum(usable.map((p) => p.budgetOverspend));
    const categories = sum(usable.map((p) => p.categoriesOver));
    const value = n && limit > 0 ? (1 - over / limit) * 100 : null;
    drafts.push({
      key: 'BUDGET_COMPLIANCE',
      value,
      reason:
        value === null
          ? n
            ? 'Los períodos no tienen presupuestos.'
            : noPeriods
          : null,
      sentence:
        value === null
          ? null
          : over > 0
            ? `Cumpliste el presupuesto en un ${formatPct(value)}: te pasaste ${formatCop(over)} sobre límites que suman ${formatCop(limit)}, en ${categories} categoría(s).`
            : `Ninguna categoría pasó su límite (límites que suman ${formatCop(limit)}).`,
      facts: {
        budgetLimit: limit,
        overspend: over,
        categoriesOver: categories,
      },
      curve: CURVES.BUDGET_COMPLIANCE,
    });
  }

  // 6. Interest and fees paid (tagged EXPENSE).
  {
    const fees = sum(usable.map((p) => p.feesAndInterest));
    let value: number | null = null;
    let reason: string | null = null;
    if (!n || income <= 0)
      reason = n ? 'No hay ingresos registrados.' : noPeriods;
    else if (fees === 0 && cardDebt > 0) {
      reason =
        'Tienes deuda en tarjetas, pero ningún gasto está marcado con las etiquetas "interes" o "cuota-manejo".';
    } else if (unconfiguredReason && fees === 0) {
      reason = unconfiguredReason;
    } else value = (fees / income) * 100;
    drafts.push({
      key: 'FEES_AND_INTEREST',
      value,
      reason,
      sentence:
        value === null
          ? null
          : `Pagaste ${formatCop(fees)} en intereses y cuotas de manejo marcados, el ${formatPct(value)} de tu ingreso.`,
      facts: { feesAndInterest: fees, income },
      curve: CURVES.FEES_AND_INTEREST,
    });
  }

  const scores = drafts.map(metricScore);
  const total = (override?: { index: number; score: number }) => {
    let weighted = 0;
    let weights = 0;
    drafts.forEach((draft, index) => {
      const score = override?.index === index ? override.score : scores[index];
      if (score === null || score === undefined) return;
      weighted += score * METRICS[draft.key].weight;
      weights += METRICS[draft.key].weight;
    });
    return weights ? weighted / weights : null;
  };
  // Without a single period with data a total would only say "no cards": no score.
  const raw = n ? total() : null;
  const penaltyApplies = input.latePayment === true;
  const finalize = (value: number | null) =>
    value === null
      ? null
      : Math.round(penaltyApplies ? Math.min(value, LATE_PAYMENT_CAP) : value);
  const score = finalize(raw);

  const metrics: HealthMetric[] = drafts.map((draft, index) => {
    const spec = METRICS[draft.key];
    const current = scores[index] ?? null;
    let nextStep: HealthMetric['nextStep'] = null;
    if (
      draft.value !== null &&
      current !== null &&
      current < 100 &&
      score !== null
    ) {
      const candidates = spec.higherIsBetter
        ? draft.curve.filter(
            ([x, y]) => x > (draft.value as number) && y > current,
          )
        : [...draft.curve]
            .reverse()
            .filter(([x, y]) => x < (draft.value as number) && y > current);
      const target = candidates[0];
      if (target) {
        const improved = finalize(total({ index, score: target[1] })) ?? score;
        nextStep = { targetValue: target[0], scoreGain: improved - score };
      }
    }
    return {
      key: draft.key,
      label: spec.label,
      weight: spec.weight,
      status: draft.value === null ? 'INSUFFICIENT_DATA' : 'OK',
      reason: draft.reason,
      value: draft.value === null ? null : round(draft.value, 1),
      unit: spec.unit,
      score: current,
      sentence: draft.sentence,
      facts: Object.fromEntries(
        Object.entries(draft.facts).map(([k, v]) => [k, round(v, 2)]),
      ),
      nextStep,
    };
  });

  const withData = metrics.filter((metric) => metric.status === 'OK');
  const confidencePct = sum(withData.map((metric) => metric.weight));

  const dragCandidates = withData
    .filter((metric) => metric.nextStep && metric.nextStep.scoreGain > 0)
    .sort(
      (a, b) =>
        b.weight * (100 - (b.score ?? 0)) - a.weight * (100 - (a.score ?? 0)),
    );
  const drag = dragCandidates[0];
  const biggestDrag =
    drag && drag.nextStep
      ? {
          key: drag.key,
          scoreGain: drag.nextStep.scoreGain,
          sentence: `${drag.label} es lo que más resta. Si llega a ${unitText(drag.key, drag.nextStep.targetValue)}, la nota sube ${drag.nextStep.scoreGain} puntos.`,
        }
      : null;

  const best = [...withData].sort((a, b) => (b.score ?? 0) - (a.score ?? 0))[0];
  const goingWell =
    best && (best.score ?? 0) >= 60 && best.value !== null
      ? [`${best.label}: va bien (${unitText(best.key, best.value)}).`]
      : [];

  const band = score === null ? null : bandFor(score);
  return {
    score,
    band: band?.band ?? null,
    bandLabel: band?.label ?? null,
    confidencePct,
    window: {
      periods: input.periods.map((p) => ({
        id: p.id,
        label: p.label,
        hasData: p.expenseRows > 0,
      })),
      periodsWithData: n,
    },
    metrics,
    penalties: [
      {
        key: 'LATE_PAYMENT',
        status: input.latePayment === null ? 'INSUFFICIENT_DATA' : 'OK',
        applied: penaltyApplies,
        reason:
          input.latePayment === null
            ? 'El pago mínimo de las tarjetas no se guarda todavía: llega con los extractos (fase 3).'
            : null,
      },
    ],
    info: {
      overLimitCards: configured
        .filter((card) => (card.overLimit ?? 0) > 0)
        .map((card) => ({
          id: card.id,
          name: card.name,
          overLimit: card.overLimit ?? 0,
        })),
      cushionWithoutGoalsMonths: cushionWithoutGoals,
      goalsSavings: input.goalsSavings,
    },
    explanation: {
      biggestDrag,
      goingWell,
      footer: `Calculado con ${n} período(s) cerrado(s); confianza ${confidencePct} %.`,
      missing: metrics
        .filter((metric) => metric.status === 'INSUFFICIENT_DATA')
        .map((metric) => `${metric.label}: ${metric.reason ?? ''}`.trim()),
    },
  };
}
