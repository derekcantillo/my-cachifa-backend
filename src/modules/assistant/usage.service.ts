import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig, AssistantModels } from '@config/configuration';
import { CurrentUserService } from '@common/services/current-user.service';
import { AuditService } from './audit/audit.service';
import {
  BudgetGuardService,
  type BudgetStatus,
} from './budget/budget-guard.service';
import { AssistantLlmClient } from './llm/llm-client';

export interface IUsageResponse extends BudgetStatus {
  /** Model calls this month (Bogotá). */
  monthCalls: number;
  /** `anthropic`, `fake` (canned answers, no cost) or `off` (no API key). */
  llm: 'anthropic' | 'fake' | 'off';
  models: AssistantModels;
}

/** `GET /assistant/usage`: the month's spending and caps, from the audit log. */
@Injectable()
export class UsageService {
  constructor(
    private readonly currentUser: CurrentUserService,
    private readonly budget: BudgetGuardService,
    private readonly audit: AuditService,
    private readonly llm: AssistantLlmClient,
    private readonly config: ConfigService<AppConfig, true>,
  ) {}

  async getUsage(now = new Date()): Promise<IUsageResponse> {
    const userId = await this.currentUser.getUserId();
    const status = await this.budget.status(userId, now);
    const { llm, models } = this.config.get('assistant', { infer: true });
    return {
      ...status,
      monthCalls: await this.audit.callsSince(
        userId,
        new Date(status.month.from),
      ),
      llm: !this.llm.available ? 'off' : llm,
      models,
    };
  }
}
