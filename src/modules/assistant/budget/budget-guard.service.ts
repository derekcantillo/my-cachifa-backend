import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '@config/configuration';
import {
  startOfFinancialDay,
  toFinancialCalendarDate,
} from '@common/utils/period.util';
import {
  shiftMonth,
  startOfFinancialCalendarDay,
} from '@modules/accounts/lib/credit-card';
import { AuditService } from '../audit/audit.service';
import { maxOutputCostMicroUsd } from '../llm/pricing';

/** The warning shows from this % of either cap (J.2). */
export const WARN_AT_PCT = 80;

const MICRO = 1_000_000;

export interface BudgetStatus {
  month: { from: string; spentUsd: number; budgetUsd: number; pct: number };
  day: { from: string; spentUsd: number; budgetUsd: number; pct: number };
  /** ≥ 80 % of the monthly or the daily cap. */
  warning: boolean;
  /** A cap is reached: no model call goes out until it resets. */
  blocked: boolean;
  /** First day of next month (Bogotá), `YYYY-MM-DD`. */
  monthResetsOn: string;
}

const usd = (micro: number) => Math.round(micro / 100) / 10_000;
const pct = (micro: number, budgetUsd: number) =>
  budgetUsd > 0 ? Math.round((micro / (budgetUsd * MICRO)) * 1000) / 10 : 100;

/**
 * Spending caps of B.4: the month and the day are Bogotá's, and the spent
 * amount is the sum of `cost_micro_usd` in the audit log. A call goes out only
 * if, even using all of its `max_tokens`, it would stay under both caps, so
 * the caps are never passed (input tokens aside, a few cents at most).
 */
@Injectable()
export class BudgetGuardService {
  constructor(
    private readonly audit: AuditService,
    private readonly config: ConfigService<AppConfig, true>,
  ) {}

  async status(userId: string, now: Date = new Date()): Promise<BudgetStatus> {
    const { monthlyBudgetUsd, dailyBudgetUsd } = this.config.get('assistant', {
      infer: true,
    });
    const today = toFinancialCalendarDate(now);
    const monthStart = startOfFinancialCalendarDay({ ...today, day: 1 });
    const dayStart = startOfFinancialDay(now);
    const [monthMicro, dayMicro] = await Promise.all([
      this.audit.costSince(userId, monthStart),
      this.audit.costSince(userId, dayStart),
    ]);
    const next = shiftMonth(today.year, today.month, 1);
    const monthPct = pct(monthMicro, monthlyBudgetUsd);
    const dayPct = pct(dayMicro, dailyBudgetUsd);
    return {
      month: {
        from: monthStart.toISOString(),
        spentUsd: usd(monthMicro),
        budgetUsd: monthlyBudgetUsd,
        pct: monthPct,
      },
      day: {
        from: dayStart.toISOString(),
        spentUsd: usd(dayMicro),
        budgetUsd: dailyBudgetUsd,
        pct: dayPct,
      },
      warning: monthPct >= WARN_AT_PCT || dayPct >= WARN_AT_PCT,
      blocked: monthPct >= 100 || dayPct >= 100,
      monthResetsOn: `${next.year}-${String(next.month).padStart(2, '0')}-01`,
    };
  }

  /** 429 (and an audit row) if a call of up to `maxTokens` could pass a cap. */
  async assertCanCall(
    userId: string,
    model: string,
    maxTokens: number,
    conversationId: string | null,
    now: Date = new Date(),
  ): Promise<void> {
    const status = await this.status(userId, now);
    const reserveUsd = maxOutputCostMicroUsd(model, maxTokens) / MICRO;
    const overMonth =
      status.month.spentUsd + reserveUsd > status.month.budgetUsd;
    const overDay = status.day.spentUsd + reserveUsd > status.day.budgetUsd;
    if (!overMonth && !overDay) return;

    await this.audit.record({
      userId,
      actor: 'SYSTEM',
      action: 'BUDGET_BLOCKED',
      conversationId,
      model,
      errorCode: overMonth ? 'MONTHLY_CAP' : 'DAILY_CAP',
    });
    const [year, month] = status.monthResetsOn.split('-');
    throw new HttpException(
      overMonth
        ? `Llegaste al tope de gasto del asistente de este mes (${status.month.budgetUsd} US$). Se reinicia el 1/${Number(month)}/${year}.`
        : `Llegaste al tope de gasto del asistente de hoy (${status.day.budgetUsd} US$). Se reinicia mañana.`,
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
