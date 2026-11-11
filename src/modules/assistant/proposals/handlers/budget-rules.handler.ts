import {
  BadRequestException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Category } from '@prisma/client';
import { CurrentUserService } from '@common/services/current-user.service';
import { BudgetRulesService } from '@modules/budget-rules/budget-rules.service';
import { UpsertBudgetRulesDto } from '@modules/budget-rules/dto/upsert-budget-rules.dto';
import { PrismaService } from '@modules/prisma/prisma.service';
import { ToolInputError } from '../../tools/read-tools.service';
import { strictTool, type ToolInput } from '../../tools/tool-input';
import { validateBody } from '../lib/dto-validation';
import {
  type AppliedProposal,
  type PreparedProposal,
  type ProposalHandler,
  type RevertResult,
  type StoredProposal,
} from './handler.types';
import { PreviewService } from './preview.service';

const CATEGORIES = Object.values(Category);

export const BUDGET_RULE_TOOLS = [
  strictTool(
    'propose_budget_rules',
    'Propose budget rules: each category gets a % of the budget base (targetPercentage 0-100), or null to delete its rule. Only the categories listed change. Rules do not touch existing budgets until Derek recalculates a period.',
    {
      rules: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            category: { type: 'string', enum: CATEGORIES },
            targetPercentage: { type: ['number', 'null'] },
          },
          required: ['category', 'targetPercentage'],
          additionalProperties: false,
        },
      },
    },
  ),
];

type RuleSet = Partial<Record<Category, number | null>>;

/**
 * Budget rules (B.2: `SET_BUDGET_RULES`): `PUT /budget-rules` for the
 * percentages and `DELETE /budget-rules/:category` for the ones set to null.
 * The inverse puts back what each listed category had (a rule or none).
 */
@Injectable()
export class BudgetRuleProposalsService implements ProposalHandler {
  readonly kinds = ['SET_BUDGET_RULES'] as const;

  constructor(
    private readonly prisma: PrismaService,
    private readonly currentUser: CurrentUserService,
    private readonly rules: BudgetRulesService,
    private readonly preview: PreviewService,
  ) {}

  async prepareFromTool(
    name: string,
    input: ToolInput,
  ): Promise<PreparedProposal> {
    if (name !== 'propose_budget_rules')
      throw new ToolInputError(`Unknown tool ${name}`);
    const raw = input['rules'];
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new ToolInputError('rules must be a non-empty list');
    }
    const after: RuleSet = {};
    for (const item of raw as Record<string, unknown>[]) {
      const category = item['category'] as Category;
      const pct = item['targetPercentage'];
      if (!CATEGORIES.includes(category)) {
        throw new ToolInputError(`Unknown category ${String(category)}`);
      }
      if (category in after)
        throw new ToolInputError(`${category} is listed twice`);
      if (pct !== null && (typeof pct !== 'number' || !Number.isFinite(pct))) {
        throw new ToolInputError('targetPercentage must be a number or null');
      }
      after[category] = pct;
    }
    const upserts = this.upserts(after);
    if (upserts.length > 0)
      validateBody(UpsertBudgetRulesDto, { rules: upserts });

    const current = await this.currentRules();
    const before: RuleSet = Object.fromEntries(
      Object.keys(after).map((c) => [c, current[c as Category] ?? null]),
    );
    const totalAfter = Object.entries({ ...current, ...after }).reduce(
      (sum, [, pct]) => sum + (pct ?? 0),
      0,
    );
    const changes = (Object.keys(after) as Category[])
      .filter((c) => before[c] !== after[c])
      .map((c) => ({ field: c, before: before[c], after: after[c] }));
    if (changes.length === 0)
      throw new ToolInputError('The rules are already like that');
    return {
      kind: 'SET_BUDGET_RULES',
      payload: { rules: after },
      preview: this.preview.plain({
        changes,
        summary: `Reglas de presupuesto: ${changes.length} categoría(s); suman ${Math.round(totalAfter * 100) / 100} %`,
        warnings: [
          'Budgets are not recalculated by this: recalculate the period afterwards to see the new limits.',
          ...(totalAfter > 100
            ? ['The rules add up to more than 100 % of the budget base.']
            : []),
        ],
      }),
      before,
      targetId: null,
      targetUpdatedAt: null,
    };
  }

  async apply(proposal: StoredProposal): Promise<AppliedProposal> {
    if (proposal.kind !== 'SET_BUDGET_RULES') {
      throw new BadRequestException(`Unknown proposal kind ${proposal.kind}`);
    }
    const after = (proposal.payload as { rules: RuleSet }).rules;
    await this.write(after);
    return {
      targetId: 'budget-rules',
      targetUpdatedAt: null,
      inverse: { op: 'RESTORE_RULES', applied: after, rules: proposal.before },
      effects: {},
    };
  }

  async revert(proposal: StoredProposal): Promise<RevertResult> {
    const inverse = proposal.inverse as {
      applied?: RuleSet;
      rules?: RuleSet;
    } | null;
    if (!inverse?.applied || !inverse.rules) {
      return { ok: false, conflict: 'No stored inverse' };
    }
    const current = await this.currentRules();
    const changed = (Object.keys(inverse.applied) as Category[]).filter(
      (c) => (current[c] ?? null) !== inverse.applied?.[c],
    );
    if (changed.length > 0) {
      return {
        ok: false,
        conflict: `The rules of ${changed.join(', ')} changed after the assistant set them: fix them by hand`,
      };
    }
    try {
      await this.write(inverse.rules);
      return { ok: true, targetId: 'budget-rules', targetUpdatedAt: null };
    } catch (error) {
      if (error instanceof HttpException)
        return { ok: false, conflict: error.message };
      throw error;
    }
  }

  currentVersion(): Promise<undefined> {
    return Promise.resolve(undefined);
  }

  private upserts(
    set: RuleSet,
  ): { category: Category; targetPercentage: number }[] {
    return (Object.entries(set) as [Category, number | null][])
      .filter(([, pct]) => pct !== null)
      .map(([category, pct]) => ({
        category,
        targetPercentage: pct as number,
      }));
  }

  /** Percentages through PUT, nulls through DELETE (a missing rule is fine). */
  private async write(set: RuleSet): Promise<void> {
    const upserts = this.upserts(set);
    if (upserts.length > 0) {
      await this.rules.upsertMany(
        validateBody(UpsertBudgetRulesDto, { rules: upserts }),
      );
    }
    for (const [category, pct] of Object.entries(set) as [
      Category,
      number | null,
    ][]) {
      if (pct !== null) continue;
      try {
        await this.rules.remove(category);
      } catch (error) {
        if (!(error instanceof NotFoundException)) throw error;
      }
    }
  }

  private async currentRules(): Promise<RuleSet> {
    const userId = await this.currentUser.getUserId();
    const rows = await this.prisma.budgetRule.findMany({ where: { userId } });
    return Object.fromEntries(
      rows.map((row) => [row.category, row.targetPercentage.toNumber()]),
    );
  }
}
