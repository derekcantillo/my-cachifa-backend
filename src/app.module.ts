import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import * as Joi from 'joi';
import configuration from '@config/configuration';
import { CommonModule } from '@common/common.module';
import { PrismaModule } from '@modules/prisma/prisma.module';
import { AccountsModule } from '@modules/accounts/accounts.module';
import { AdminModule } from '@modules/admin/admin.module';
import { AlertsModule } from '@modules/alerts/alerts.module';
import { AssistantModule } from '@modules/assistant/assistant.module';
import { PRICED_MODELS } from '@modules/assistant/llm/pricing';
import { BudgetRulesModule } from '@modules/budget-rules/budget-rules.module';
import { BudgetsModule } from '@modules/budgets/budgets.module';
import { ExpensesModule } from '@modules/expenses/expenses.module';
import { GoalsModule } from '@modules/goals/goals.module';
import { HealthModule } from '@modules/health/health.module';
import { InstallmentPlansModule } from '@modules/installment-plans/installment-plans.module';
import { InstitutionsModule } from '@modules/institutions/institutions.module';
import { LoansModule } from '@modules/loans/loans.module';
import { FinancialPeriodsModule } from '@modules/financial-periods/financial-periods.module';
import { NetWorthModule } from '@modules/net-worth/net-worth.module';
import { PeriodLedgerModule } from '@modules/period-ledger/period-ledger.module';
import { RecurringExpensesModule } from '@modules/recurring-expenses/recurring-expenses.module';
import { ReportsModule } from '@modules/reports/reports.module';
import { SettingsModule } from '@modules/settings/settings.module';
import { WhatsAppModule } from '@modules/whatsapp/whatsapp.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [configuration],
      validationSchema: Joi.object({
        PORT: Joi.number().default(3000),
        NODE_ENV: Joi.string()
          .valid('development', 'production', 'test')
          .default('development'),
        API_KEY: Joi.string().min(32).required(),
        DATABASE_URL: Joi.string().required(),
        WA_PHONE_NUMBER_ID: Joi.string().required(),
        WA_ACCESS_TOKEN: Joi.string().required(),
        WA_VERIFY_TOKEN: Joi.string().required(),
        WA_WEBHOOK_SECRET: Joi.string().required(),
        MY_WA_NUMBER: Joi.string().required(),
        WHATSAPP_REPLIES_ENABLED: Joi.boolean().default(false),
        ANTHROPIC_API_KEY: Joi.string().optional().allow(''),
        ASSISTANT_LLM: Joi.string()
          .valid('anthropic', 'fake')
          .default('anthropic'),
        // Only models with a price in pricing.ts: without it the caps cannot work.
        ASSISTANT_MODEL_CHAT: Joi.string()
          .valid(...PRICED_MODELS)
          .allow('')
          .optional(),
        ASSISTANT_MODEL_CLASSIFY: Joi.string()
          .valid(...PRICED_MODELS)
          .allow('')
          .optional(),
        ASSISTANT_MODEL_EXTRACT: Joi.string()
          .valid(...PRICED_MODELS)
          .allow('')
          .optional(),
        ASSISTANT_MONTHLY_BUDGET_USD: Joi.number().min(0).default(20),
        ASSISTANT_DAILY_BUDGET_USD: Joi.number().min(0).default(3),
        ASSISTANT_OWNER_NAMES: Joi.string().optional().allow(''),
        ASSISTANT_OWN_PHONES: Joi.string().optional().allow(''),
        ASSISTANT_PRIVATE_NAMES: Joi.string().optional().allow(''),
        ASSISTANT_BACKUP_MARKER_DIR: Joi.string().optional().allow(''),
        ASSISTANT_BACKUP_STATUS_DIR: Joi.string().optional().allow(''),
      }),
      validationOptions: {
        allowUnknown: true,
        abortEarly: false,
      },
    }),
    // 60 requests/minute per IP — generous for a single-user app, low enough to
    // blunt brute-forcing of X-API-Key now that the API is publicly reachable.
    ThrottlerModule.forRoot({
      throttlers: [{ ttl: 60_000, limit: 60 }],
    }),
    ScheduleModule.forRoot(),
    PrismaModule,
    CommonModule,
    AccountsModule,
    AdminModule,
    AlertsModule,
    AssistantModule,
    BudgetRulesModule,
    BudgetsModule,
    ExpensesModule,
    GoalsModule,
    HealthModule,
    InstallmentPlansModule,
    InstitutionsModule,
    LoansModule,
    FinancialPeriodsModule,
    NetWorthModule,
    PeriodLedgerModule,
    RecurringExpensesModule,
    ReportsModule,
    SettingsModule,
    WhatsAppModule,
  ],
  providers: [
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule {}
