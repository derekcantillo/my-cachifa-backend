import { Injectable } from '@nestjs/common';
import type Anthropic from '@anthropic-ai/sdk';
import { Category, TransactionType } from '@prisma/client';
import { toFinancialCalendarDate } from '@common/utils/period.util';
import { CurrentUserService } from '@common/services/current-user.service';
import { AccountsService } from '@modules/accounts/accounts.service';
import {
  compareDates,
  formatCalendarDate,
  parseCalendarDate,
} from '@modules/accounts/lib/credit-card';
import { BudgetsService } from '@modules/budgets/budgets.service';
import { TransactionsService } from '@modules/expenses/transactions.service';
import type { ITransactionResponse } from '@modules/expenses/interfaces/transaction-response.interface';
import { FinancialPeriodService } from '@modules/financial-periods/financial-period.service';
import { toFinancialPeriodResponse } from '@modules/financial-periods/interfaces/financial-period-response.interface';
import { GoalsService } from '@modules/goals/goals.service';
import { InstallmentPlansService } from '@modules/installment-plans/installment-plans.service';
import { LoansService } from '@modules/loans/loans.service';
import { NetWorthService } from '@modules/net-worth/net-worth.service';
import { PrismaService } from '@modules/prisma/prisma.service';
import { RecurringExpensesService } from '@modules/recurring-expenses/recurring-expenses.service';
import { ReportsService } from '@modules/reports/reports.service';
import { HealthScoreService } from '../health-score/health-score.service';
import {
  KNOWLEDGE_TOPICS,
  KnowledgeService,
} from '../knowledge/knowledge.service';
import { MemoryService } from '../memory/memory.service';

/** B.2: no read covers more than 92 days or returns more than 200 rows. */
export const MAX_RANGE_DAYS = 92;
export const MAX_ROWS = 200;

/** A bad input from the model: goes back to it as an error tool result. */
export class ToolInputError extends Error {}

export interface ToolOutput {
  result: unknown;
  /** Set by proposal tools: the draft batch the proposal went into. */
  batchId?: string;
  /** What kind of data went out, for the audit log (never the data). */
  scope: Record<string, number>;
}

type Input = Record<string, unknown>;

const nullable = (type: string, extra: Record<string, unknown> = {}) => ({
  type: [type, 'null'],
  ...extra,
});

/**
 * Strict schemas (all properties required, optional ones nullable, no extra
 * properties), sorted by name so the tool list, and with it the prompt
 * cache, never changes between requests.
 */
export const READ_TOOLS: Anthropic.Tool[] = (
  [
    {
      name: 'get_overview',
      description:
        "Snapshot of Derek's finances now: net worth (totals, credit card debt, informative figures), every account with its current balance (credit cards with debt, available credit and over-limit), and the current period.",
      input_schema: {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      },
    },
    {
      name: 'list_periods',
      description:
        'Financial periods (each opens with a salary; salary to salary), newest first: id, label, start, end (exclusive) and whether it is open.',
      input_schema: {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      },
    },
    {
      name: 'get_period_summary',
      description:
        'One period: ledger (opening balance, income, expenses, savings, closing), budgets per category (limit, spent, %), spending by category, fixed expenses and card installments still to record. periodId null = current period.',
      input_schema: {
        type: 'object',
        properties: { periodId: nullable('string') },
        required: ['periodId'],
        additionalProperties: false,
      },
    },
    {
      name: 'search_transactions',
      description: `Movements between two days (YYYY-MM-DD, Bogotá, both included, at most ${MAX_RANGE_DAYS} days), oldest first, at most ${MAX_ROWS} rows. Optional filters: account (as origin, or as destination of a TRANSFER), type, category, text in the description, minimum amount. Use null for filters you do not need.`,
      input_schema: {
        type: 'object',
        properties: {
          from: { type: 'string', description: 'YYYY-MM-DD' },
          to: { type: 'string', description: 'YYYY-MM-DD' },
          accountId: nullable('string'),
          type: nullable('string', {
            enum: [...Object.values(TransactionType), null],
          }),
          category: nullable('string', {
            enum: [...Object.values(Category), null],
          }),
          text: nullable('string'),
          minAmount: nullable('number'),
        },
        required: [
          'from',
          'to',
          'accountId',
          'type',
          'category',
          'text',
          'minAmount',
        ],
        additionalProperties: false,
      },
    },
    {
      name: 'get_account_balance_at',
      description:
        'Balance of one account at the end of a past day (YYYY-MM-DD, Bogotá). basis says how it was obtained: FROM_ANCHOR (exact), BEFORE_ANCHOR (backwards from the bank anchor, exact only if that stretch is fully recorded) or NO_ANCHOR.',
      input_schema: {
        type: 'object',
        properties: {
          accountId: { type: 'string' },
          date: { type: 'string', description: 'YYYY-MM-DD' },
        },
        required: ['accountId', 'date'],
        additionalProperties: false,
      },
    },
    {
      name: 'get_installment_plans',
      description:
        'Credit card installment plans: principal, installments, monthly rate, current installment ("9/24"), principal still to bill, estimated remaining interest, status. accountId null = every card.',
      input_schema: {
        type: 'object',
        properties: { accountId: nullable('string') },
        required: ['accountId'],
        additionalProperties: false,
      },
    },
    {
      name: 'get_goals',
      description:
        'Savings goals: target, saved so far, %, target date, status and the monthly contribution the goal needs (plan, computed by the backend).',
      input_schema: {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      },
    },
    {
      name: 'get_loans',
      description:
        'Money Derek lent: amount, repaid, remaining, status and dates. Repayments are not income.',
      input_schema: {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      },
    },
    {
      name: 'get_recurring_expenses',
      description:
        'Fixed monthly expenses: name, category, estimated amount, day of the month, active.',
      input_schema: {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      },
    },
    {
      name: 'read_app_docs',
      description:
        "The app's rules on one topic (how it computes periods, the ledger, budgets, anchors, transfers, credit cards, installment plans, goals). Read it before explaining a rule you are not sure about; never guess how the app computes something.",
      input_schema: {
        type: 'object',
        properties: { topic: { type: 'string', enum: [...KNOWLEDGE_TOPICS] } },
        required: ['topic'],
        additionalProperties: false,
      },
    },
    {
      name: 'get_memory',
      description:
        'What CashifAI remembers about Derek (ACTIVE entries: profile, facts, preferences). Also sent at the start of each conversation; call it to check before proposing a new one.',
      input_schema: {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      },
    },
    {
      name: 'get_health_score',
      description:
        'Financial thermometer computed by the backend over the last 3 closed periods: total score 0-100, band, confidence, each metric with value, score, a ready sentence, what is missing, and the metric that subtracts the most. periodId null = up to the last closed period.',
      input_schema: {
        type: 'object',
        properties: { periodId: nullable('string') },
        required: ['periodId'],
        additionalProperties: false,
      },
    },
  ] satisfies Anthropic.Tool[]
)
  .map((tool) => ({ ...tool, strict: true }))
  .sort((a, b) => a.name.localeCompare(b.name));

const DAY_MS = 24 * 60 * 60 * 1000;

function str(input: Input, key: string, required = true): string | null {
  const value = input[key];
  if (value === null || value === undefined) {
    if (required) throw new ToolInputError(`${key} is required`);
    return null;
  }
  if (typeof value !== 'string' || value.length === 0 || value.length > 200) {
    throw new ToolInputError(`${key} must be a non-empty string`);
  }
  return value;
}

function enumValue<T extends string>(
  input: Input,
  key: string,
  values: readonly T[],
): T | null {
  const value = str(input, key, false);
  if (value === null) return null;
  if (!values.includes(value as T)) {
    throw new ToolInputError(`${key} must be one of ${values.join(', ')}`);
  }
  return value as T;
}

/** What the model sees of a movement: no internal ids it does not need. */
function compactTransaction(row: ITransactionResponse) {
  const day = toFinancialCalendarDate(new Date(row.transactionDate));
  return {
    id: row.id,
    date: formatCalendarDate(day),
    amount: row.amount,
    type: row.type,
    category: row.category,
    description: row.description,
    account: row.account?.name ?? null,
    toAccount: row.toAccount?.name ?? null,
    tags: row.tags,
    fixedExpense: row.recurringExpenseId !== null,
    installment:
      row.installmentNumber !== null ? row.installmentNumber : undefined,
  };
}

/**
 * The read tools of B.2. They call the existing services in-process (so the
 * global 60 req/min limit does not apply) and never write: no period or
 * ledger is built on the way.
 */
@Injectable()
export class ReadToolsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly currentUser: CurrentUserService,
    private readonly accounts: AccountsService,
    private readonly netWorth: NetWorthService,
    private readonly periods: FinancialPeriodService,
    private readonly budgets: BudgetsService,
    private readonly reports: ReportsService,
    private readonly recurring: RecurringExpensesService,
    private readonly installmentPlans: InstallmentPlansService,
    private readonly transactions: TransactionsService,
    private readonly goals: GoalsService,
    private readonly loans: LoansService,
    private readonly healthScore: HealthScoreService,
    private readonly memory: MemoryService,
    private readonly knowledge: KnowledgeService,
  ) {}

  get definitions(): Anthropic.Tool[] {
    return READ_TOOLS;
  }

  async execute(name: string, rawInput: unknown): Promise<ToolOutput> {
    if (
      rawInput === null ||
      typeof rawInput !== 'object' ||
      Array.isArray(rawInput)
    ) {
      throw new ToolInputError('input must be an object');
    }
    const input = rawInput as Input;
    switch (name) {
      case 'get_overview':
        return this.overview();
      case 'list_periods': {
        const periods = await this.periods.findAll();
        return {
          result: periods.map((period) => ({
            ...period,
            open: period.endDate === null,
          })),
          scope: { periods: periods.length },
        };
      }
      case 'get_period_summary':
        return this.periodSummary(str(input, 'periodId', false));
      case 'search_transactions':
        return this.searchTransactions(input);
      case 'get_account_balance_at': {
        const result = await this.accounts.balanceAt(
          str(input, 'accountId') as string,
          str(input, 'date') as string,
        );
        return { result, scope: { accounts: 1 } };
      }
      case 'get_installment_plans': {
        const accountId = str(input, 'accountId', false);
        const plans = await this.installmentPlans.findAll(
          accountId ? { accountId } : {},
        );
        return { result: plans, scope: { plans: plans.length } };
      }
      case 'get_goals': {
        const goals = await this.goals.findAll();
        return {
          // The contribution history is not needed to advise.
          result: goals.map(({ contributions, ...goal }) => ({
            ...goal,
            contributionsCount: contributions.length,
          })),
          scope: { goals: goals.length },
        };
      }
      case 'get_loans': {
        const loans = await this.loans.findAll();
        return { result: loans, scope: { loans: loans.length } };
      }
      case 'get_recurring_expenses': {
        const expenses = await this.recurring.findAll();
        return {
          result: expenses,
          scope: { recurringExpenses: expenses.length },
        };
      }
      case 'read_app_docs': {
        const topic = enumValue(input, 'topic', KNOWLEDGE_TOPICS);
        const doc = topic ? this.knowledge.read(topic) : null;
        if (!doc) throw new ToolInputError('topic is required');
        return { result: doc, scope: { docs: 1 } };
      }
      case 'get_memory': {
        const entries = await this.memory.active();
        return {
          result: entries.map(({ id, kind, text, origin }) => ({
            id,
            kind,
            text,
            origin,
          })),
          scope: { memory: entries.length },
        };
      }
      case 'get_health_score': {
        const score = await this.healthScore.getHealthScore(
          str(input, 'periodId', false) ?? undefined,
        );
        return {
          result: score,
          scope: { periods: score.window.periods.length },
        };
      }
      default:
        throw new ToolInputError(`Unknown tool ${name}`);
    }
  }

  private async overview(): Promise<ToolOutput> {
    const userId = await this.currentUser.getUserId();
    const [netWorth, accounts, current] = await Promise.all([
      this.netWorth.getNetWorth(),
      this.accounts.findAll(),
      // Read-only: never creates the starting period (null if there is none).
      this.periods
        .findCurrentReadOnly(this.prisma, userId)
        .then((period) => (period ? toFinancialPeriodResponse(period) : null)),
    ]);
    return {
      result: {
        today: formatCalendarDate(toFinancialCalendarDate(new Date())),
        currentPeriod: current,
        netWorth: {
          netWorth: netWorth.netWorth,
          totals: netWorth.totals,
          liabilities: netWorth.liabilities,
          receivables: netWorth.assets.receivables,
          info: netWorth.info,
        },
        accounts: accounts.map((account) => ({
          id: account.id,
          name: account.name,
          type: account.type,
          institution: account.institution?.name ?? null,
          currentBalance: account.currentBalance,
          anchorDate: account.initialBalanceDate,
          creditCard: account.creditCard,
        })),
      },
      scope: { accounts: accounts.length },
    };
  }

  private async periodSummary(periodId: string | null): Promise<ToolOutput> {
    const userId = await this.currentUser.getUserId();
    // Read-only: an explicit id is only looked up; without one, the open
    // period or the latest closed one. Nothing is ever created here.
    const period = periodId
      ? await this.periods.findOwnedPeriod(this.prisma, userId, periodId)
      : await this.periods.findCurrentReadOnly(this.prisma, userId);
    if (!period) {
      throw new ToolInputError(
        'There is no financial period yet: no salary or movement has been recorded.',
      );
    }
    const [ledger, budgets, distribution, pendingFixed, pendingInstallments] =
      await Promise.all([
        this.prisma.periodLedger.findUnique({
          where: { userId_periodId: { userId, periodId: period.id } },
        }),
        this.budgets.findAll(period.id),
        this.reports.getDistribution(period.id),
        this.recurring.findPending(period.id),
        this.installmentPlans.findPending(period.id),
      ]);
    return {
      result: {
        period: {
          id: period.id,
          label: period.label,
          startDate: period.startDate.toISOString(),
          endDate: period.endDate?.toISOString() ?? null,
          open: period.endDate === null,
        },
        ledger: ledger
          ? {
              openingBalance: ledger.openingBalance.toNumber(),
              income: ledger.income.toNumber(),
              expenses: ledger.expenses.toNumber(),
              savings: ledger.savings.toNumber(),
              closingBalance: ledger.closingBalance.toNumber(),
            }
          : null,
        budgets: budgets.map(
          ({ category, limitAmount, spentAmount, percentage }) => ({
            category,
            limitAmount,
            spentAmount,
            percentage,
          }),
        ),
        spendingByCategory: distribution,
        fixedExpensesToRecord: pendingFixed.map(
          ({ name, category, estimatedAmount, dayOfMonth }) => ({
            name,
            category,
            estimatedAmount,
            dayOfMonth,
          }),
        ),
        installmentsToRecord: pendingInstallments,
      },
      scope: { periods: 1, budgets: budgets.length },
    };
  }

  private async searchTransactions(input: Input): Promise<ToolOutput> {
    const from = str(input, 'from') as string;
    const to = str(input, 'to') as string;
    const fromDay = parseCalendarDate(from);
    const toDay = parseCalendarDate(to);
    if (!fromDay || !toDay) {
      throw new ToolInputError('from and to must be valid YYYY-MM-DD');
    }
    if (compareDates(fromDay, toDay) > 0) {
      throw new ToolInputError('from cannot be after to');
    }
    const days =
      (Date.UTC(toDay.year, toDay.month - 1, toDay.day) -
        Date.UTC(fromDay.year, fromDay.month - 1, fromDay.day)) /
        DAY_MS +
      1;
    if (days > MAX_RANGE_DAYS) {
      throw new ToolInputError(
        `The range is ${days} days; the maximum is ${MAX_RANGE_DAYS}`,
      );
    }
    const type = enumValue(input, 'type', Object.values(TransactionType));
    const category = enumValue(input, 'category', Object.values(Category));
    const text = str(input, 'text', false)?.toLowerCase() ?? null;
    const minAmount = input['minAmount'];
    if (
      minAmount !== null &&
      minAmount !== undefined &&
      (typeof minAmount !== 'number' || !Number.isFinite(minAmount))
    ) {
      throw new ToolInputError('minAmount must be a number or null');
    }

    const rows = (
      await this.transactions.findInRange(
        from,
        to,
        str(input, 'accountId', false) ?? undefined,
      )
    ).filter(
      (row) =>
        (!type || row.type === type) &&
        (!category || row.category === category) &&
        (!text || (row.description ?? '').toLowerCase().includes(text)) &&
        (typeof minAmount !== 'number' || row.amount >= minAmount),
    );
    return {
      result: {
        total: rows.length,
        truncated: rows.length > MAX_ROWS,
        rows: rows.slice(0, MAX_ROWS).map(compactTransaction),
      },
      scope: { rows: Math.min(rows.length, MAX_ROWS) },
    };
  }
}
