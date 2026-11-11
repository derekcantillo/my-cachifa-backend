import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '@config/configuration';
import { AccountsModule } from '@modules/accounts/accounts.module';
import { BudgetRulesModule } from '@modules/budget-rules/budget-rules.module';
import { BudgetsModule } from '@modules/budgets/budgets.module';
import { ExpensesModule } from '@modules/expenses/expenses.module';
import { FinancialPeriodsModule } from '@modules/financial-periods/financial-periods.module';
import { GoalsModule } from '@modules/goals/goals.module';
import { InstitutionsModule } from '@modules/institutions/institutions.module';
import { InstallmentPlansModule } from '@modules/installment-plans/installment-plans.module';
import { LoansModule } from '@modules/loans/loans.module';
import { NetWorthModule } from '@modules/net-worth/net-worth.module';
import { RecurringExpensesModule } from '@modules/recurring-expenses/recurring-expenses.module';
import { ReportsModule } from '@modules/reports/reports.module';
import { AssistantController } from './assistant.controller';
import { AuditService } from './audit/audit.service';
import { BackupCheckService } from './backup/backup-check.service';
import { BudgetGuardService } from './budget/budget-guard.service';
import { ChatService } from './chat/chat.service';
import { ConversationPurgeCron } from './chat/conversation-purge.cron';
import { HealthScoreService } from './health-score/health-score.service';
import { AnthropicLlmClient } from './llm/anthropic-llm.client';
import { FakeLlmClient } from './llm/fake-llm.client';
import { AssistantLlmClient } from './llm/llm-client';
import { PrivacyService } from './privacy/privacy.service';
import { ApplyEngineService } from './proposals/apply-engine.service';
import type { ProposalHandler } from './proposals/handlers/handler.types';
import {
  PROPOSAL_HANDLERS,
  ProposalHandlersService,
} from './proposals/handlers/proposal-handlers.service';
import { MovementProposalsService } from './proposals/movement-proposals.service';
import {
  ANCHOR_TOOLS,
  AnchorProposalsService,
} from './proposals/handlers/anchor.handler';
import {
  INSTALLMENT_TOOLS,
  InstallmentProposalsService,
} from './proposals/handlers/installments.handler';
import {
  BUDGET_RULE_TOOLS,
  BudgetRuleProposalsService,
} from './proposals/handlers/budget-rules.handler';
import {
  MEMORY_TOOLS,
  MemoryProposalsService,
} from './proposals/handlers/memory.handler';
import { KnowledgeService } from './knowledge/knowledge.service';
import { MemoryService } from './memory/memory.service';
import {
  GOAL_TOOLS,
  GoalProposalsService,
} from './proposals/handlers/goals.handler';
import {
  LOAN_TOOLS,
  LoanProposalsService,
} from './proposals/handlers/loans.handler';
import { PreviewService } from './proposals/handlers/preview.service';
import {
  RECURRING_TOOLS,
  RecurringProposalsService,
} from './proposals/handlers/recurring.handler';
import {
  PRODUCT_TOOLS,
  ProductProposalsService,
} from './proposals/handlers/products.handler';

/** Each family of proposals (B.2): its handler applies and undoes it. */
/** Families with their own propose_* tools. Movements are prepared inline. */
const FAMILIES = [
  { handler: ProductProposalsService, tools: PRODUCT_TOOLS },
  { handler: AnchorProposalsService, tools: ANCHOR_TOOLS },
  { handler: RecurringProposalsService, tools: RECURRING_TOOLS },
  { handler: InstallmentProposalsService, tools: INSTALLMENT_TOOLS },
  { handler: LoanProposalsService, tools: LOAN_TOOLS },
  { handler: GoalProposalsService, tools: GOAL_TOOLS },
  { handler: BudgetRuleProposalsService, tools: BUDGET_RULE_TOOLS },
  { handler: MemoryProposalsService, tools: MEMORY_TOOLS },
];
const HANDLERS = [MovementProposalsService, ...FAMILIES.map((f) => f.handler)];
import { ProposalsService } from './proposals/proposals.service';
import {
  PROPOSE_TOOL_FAMILIES,
  ProposeToolsService,
  type ToolFamily,
  type ToolFamilyRegistration,
} from './tools/propose-tools.service';
import { ReadToolsService } from './tools/read-tools.service';
import { UsageService } from './usage.service';

@Module({
  imports: [
    AccountsModule,
    BudgetRulesModule,
    BudgetsModule,
    ExpensesModule,
    FinancialPeriodsModule,
    GoalsModule,
    InstitutionsModule,
    InstallmentPlansModule,
    LoansModule,
    NetWorthModule,
    RecurringExpensesModule,
    ReportsModule,
  ],
  controllers: [AssistantController],
  providers: [
    {
      provide: AssistantLlmClient,
      inject: [ConfigService],
      useFactory: (config: ConfigService<AppConfig, true>) => {
        const { llm, anthropicApiKey } = config.get('assistant', {
          infer: true,
        });
        return llm === 'fake'
          ? new FakeLlmClient()
          : new AnthropicLlmClient(anthropicApiKey);
      },
    },
    ApplyEngineService,
    AuditService,
    BackupCheckService,
    BudgetGuardService,
    ChatService,
    ConversationPurgeCron,
    HealthScoreService,
    ...HANDLERS,
    {
      provide: PROPOSAL_HANDLERS,
      inject: HANDLERS,
      useFactory: (...handlers: ProposalHandler[]) => handlers,
    },
    ProposalHandlersService,
    MemoryService,
    KnowledgeService,
    {
      provide: PROPOSE_TOOL_FAMILIES,
      inject: FAMILIES.map((f) => f.handler),
      useFactory: (...families: ToolFamily[]): ToolFamilyRegistration[] =>
        families.map((family, i) => ({
          tools: FAMILIES[i]?.tools ?? [],
          family,
        })),
    },
    PreviewService,
    PrivacyService,
    ProposalsService,
    ProposeToolsService,
    ReadToolsService,
    UsageService,
  ],
})
export class AssistantModule {}
