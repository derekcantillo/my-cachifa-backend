import { HttpException, Inject, Injectable } from '@nestjs/common';
import type Anthropic from '@anthropic-ai/sdk';
import { Category, TransactionType } from '@prisma/client';
import { CurrentUserService } from '@common/services/current-user.service';
import { ProposalInvalidError } from '../proposals/lib/dto-validation';
import {
  MovementProposalsService,
  ProposalRejectedError,
  type MovementChanges,
} from '../proposals/movement-proposals.service';
import { ANCHOR_TOOLS } from '../proposals/handlers/anchor.handler';
import type { PreparedProposal } from '../proposals/handlers/handler.types';
import { PRODUCT_TOOLS } from '../proposals/handlers/products.handler';
import { INSTALLMENT_TOOLS } from '../proposals/handlers/installments.handler';
import { BUDGET_RULE_TOOLS } from '../proposals/handlers/budget-rules.handler';
import { MEMORY_TOOLS } from '../proposals/handlers/memory.handler';
import { GOAL_TOOLS } from '../proposals/handlers/goals.handler';
import { LOAN_TOOLS } from '../proposals/handlers/loans.handler';
import { RECURRING_TOOLS } from '../proposals/handlers/recurring.handler';
import { ProposalsService } from '../proposals/proposals.service';
import { ToolInputError, type ToolOutput } from './read-tools.service';

const nullable = (type: string, extra: Record<string, unknown> = {}) => ({
  type: [type, 'null'],
  ...extra,
});

const DATE = 'YYYY-MM-DD in Bogotá; null = today';
const REASON = {
  type: 'string',
  description:
    'One short sentence in Spanish for Derek: why you propose this (shown in the review).',
};

/**
 * Proposal tools (phase 2a): the model can only add rows to a draft batch.
 * Nothing here writes to the financial tables; Derek approves each proposal
 * in the app and a separate endpoint applies them. Strict schemas, sorted.
 */
/** Movement proposals (phase 2a). */
export const MOVEMENT_TOOLS: Anthropic.Tool[] = (
  [
    {
      name: 'propose_create_transaction',
      description:
        'Propose a NEW expense, income, saving or debt payment. Nothing is registered: Derek reviews and approves it in the app. Use only amounts and dates Derek stated. For money between his own accounts or paying a card use propose_transfer. category is required (a salary is INCOME with category SALARY).',
      input_schema: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: ['EXPENSE', 'INCOME', 'SAVING', 'DEBT_PAYMENT'],
          },
          amount: {
            type: 'number',
            description: 'Pesos, positive, at most 2 decimals',
          },
          category: { type: 'string', enum: Object.values(Category) },
          description: nullable('string'),
          accountId: nullable('string', {
            description: 'Account id from get_overview; null = no account',
          }),
          transactionDate: nullable('string', { description: DATE }),
          recurringExpenseId: nullable('string'),
          tags: nullable('array', { items: { type: 'string' } }),
          reason: REASON,
        },
        required: [
          'type',
          'amount',
          'category',
          'description',
          'accountId',
          'transactionDate',
          'recurringExpenseId',
          'tags',
          'reason',
        ],
        additionalProperties: false,
      },
    },
    {
      name: 'propose_transfer',
      description:
        "Propose moving money between two of Derek's own accounts, including paying a credit card (destination = the card). It is neither an expense nor income. Nothing is registered until Derek approves and applies it.",
      input_schema: {
        type: 'object',
        properties: {
          fromAccountId: { type: 'string' },
          toAccountId: { type: 'string' },
          amount: {
            type: 'number',
            description: 'Pesos, positive, at most 2 decimals',
          },
          description: nullable('string'),
          transactionDate: nullable('string', { description: DATE }),
          reason: REASON,
        },
        required: [
          'fromAccountId',
          'toAccountId',
          'amount',
          'description',
          'transactionDate',
          'reason',
        ],
        additionalProperties: false,
      },
    },
    {
      name: 'propose_update_transaction',
      description:
        'Propose changing an existing movement (find its id with search_transactions first). Only send the fields to change; null leaves a field as it is. Loan movements and installment purchases cannot be edited here. The type cannot change. To unlink a fixed expense set unlinkRecurringExpense to true.',
      input_schema: {
        type: 'object',
        properties: {
          transactionId: { type: 'string' },
          amount: nullable('number'),
          category: nullable('string', {
            enum: [...Object.values(Category), null],
          }),
          description: nullable('string'),
          transactionDate: nullable('string', {
            description: 'YYYY-MM-DD in Bogotá',
          }),
          accountId: nullable('string'),
          toAccountId: nullable('string', {
            description: 'Only for transfers',
          }),
          recurringExpenseId: nullable('string'),
          unlinkRecurringExpense: nullable('boolean'),
          tags: nullable('array', { items: { type: 'string' } }),
          reason: REASON,
        },
        required: [
          'transactionId',
          'amount',
          'category',
          'description',
          'transactionDate',
          'accountId',
          'toAccountId',
          'recurringExpenseId',
          'unlinkRecurringExpense',
          'tags',
          'reason',
        ],
        additionalProperties: false,
      },
    },
    {
      name: 'propose_delete_transaction',
      description:
        'Propose deleting an existing movement (find its id with search_transactions first). Only when Derek asked for it or it is clearly a duplicate. Loan movements and installment purchases cannot be deleted here.',
      input_schema: {
        type: 'object',
        properties: { transactionId: { type: 'string' }, reason: REASON },
        required: ['transactionId', 'reason'],
        additionalProperties: false,
      },
    },
  ] satisfies Anthropic.Tool[]
)
  .map((tool) => ({ ...tool, strict: true }))
  .sort((a, b) => a.name.localeCompare(b.name));

/** Every proposal tool, sorted by name so the cached prefix never changes. */
export const PROPOSE_TOOLS: Anthropic.Tool[] = [
  ...MOVEMENT_TOOLS,
  ...PRODUCT_TOOLS,
  ...ANCHOR_TOOLS,
  ...RECURRING_TOOLS,
  ...INSTALLMENT_TOOLS,
  ...LOAN_TOOLS,
  ...GOAL_TOOLS,
  ...BUDGET_RULE_TOOLS,
  ...MEMORY_TOOLS,
].sort((a, b) => a.name.localeCompare(b.name));

/** A family of proposals that prepares its own tools. */
export interface ToolFamily {
  prepareFromTool(name: string, input: Input): Promise<PreparedProposal>;
}

/** Its tools and who prepares them (provided by AssistantModule). */
export interface ToolFamilyRegistration {
  tools: readonly Anthropic.Tool[];
  family: ToolFamily;
}

export const PROPOSE_TOOL_FAMILIES = Symbol('PROPOSE_TOOL_FAMILIES');

type Input = Record<string, unknown>;

function str(input: Input, key: string, required = true): string | null {
  const value = input[key];
  if (value === null || value === undefined) {
    if (required) throw new ToolInputError(`${key} is required`);
    return null;
  }
  if (typeof value !== 'string' || value.length === 0 || value.length > 500) {
    throw new ToolInputError(`${key} must be a non-empty string`);
  }
  return value;
}

function num(input: Input, key: string, required = true): number | null {
  const value = input[key];
  if (value === null || value === undefined) {
    if (required) throw new ToolInputError(`${key} is required`);
    return null;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ToolInputError(`${key} must be a number`);
  }
  return value;
}

function oneOf<T extends string>(
  input: Input,
  key: string,
  values: readonly T[],
  required = true,
): T | null {
  const value = str(input, key, required);
  if (value === null) return null;
  if (!values.includes(value as T)) {
    throw new ToolInputError(`${key} must be one of ${values.join(', ')}`);
  }
  return value as T;
}

function strings(input: Input, key: string): string[] | null {
  const value = input[key];
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    throw new ToolInputError(`${key} must be a list of strings or null`);
  }
  return value as string[];
}

@Injectable()
export class ProposeToolsService {
  constructor(
    private readonly currentUser: CurrentUserService,
    private readonly movements: MovementProposalsService,
    private readonly proposals: ProposalsService,
    @Inject(PROPOSE_TOOL_FAMILIES) families: ToolFamilyRegistration[],
  ) {
    for (const { tools, family } of families) {
      for (const tool of tools) this.families.set(tool.name, family);
    }
  }

  /** Tool name → the family that prepares it (movements are handled inline). */
  private readonly families = new Map<string, ToolFamily>();

  get definitions(): Anthropic.Tool[] {
    return PROPOSE_TOOLS;
  }

  static handles(name: string): boolean {
    return PROPOSE_TOOLS.some((tool) => tool.name === name);
  }

  /**
   * Prepares the proposal (same DTOs as the API, preview computed by code) and
   * stores it in the conversation's draft batch. Returns what the model needs
   * to tell Derek about it. Throws `ToolInputError` for anything the model
   * should fix or give up on.
   */
  async execute(
    conversationId: string,
    name: string,
    rawInput: unknown,
    now = new Date(),
  ): Promise<ToolOutput & { batchId: string }> {
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw new ToolInputError('input must be an object');
    }
    const input = rawInput as Input;
    const userId = await this.currentUser.getUserId();
    try {
      const prepared = await this.prepare(name, input);
      const batch = await this.proposals.draftForConversation(
        userId,
        conversationId,
        now,
      );
      const proposal = await this.proposals.add(userId, batch, prepared, {
        reason: str(input, 'reason', false),
        origin: 'MODEL',
      });
      return {
        batchId: batch.id,
        result: {
          proposalId: proposal.id,
          batchId: batch.id,
          kind: prepared.kind,
          status: 'PENDING',
          preview: prepared.preview,
          note: 'Nothing was registered. Derek has to review, approve and apply this batch in the app.',
        },
        scope: { proposals: 1 },
      };
    } catch (error) {
      if (
        error instanceof ProposalInvalidError ||
        error instanceof ProposalRejectedError ||
        error instanceof HttpException
      ) {
        // A bad proposal is an error for the model to read, not a crash.
        throw new ToolInputError(error.message);
      }
      throw error;
    }
  }

  private prepare(name: string, input: Input): Promise<PreparedProposal> {
    const family = this.families.get(name);
    if (family) return family.prepareFromTool(name, input);
    switch (name) {
      case 'propose_create_transaction':
        return this.movements.prepareCreate({
          type: oneOf(
            input,
            'type',
            Object.values(TransactionType),
          ) as TransactionType,
          amount: num(input, 'amount') as number,
          category: oneOf(input, 'category', Object.values(Category)),
          description: str(input, 'description', false),
          accountId: str(input, 'accountId', false),
          transactionDate: str(input, 'transactionDate', false),
          recurringExpenseId: str(input, 'recurringExpenseId', false),
          tags: strings(input, 'tags'),
        });
      case 'propose_transfer':
        return this.movements.prepareTransfer({
          fromAccountId: str(input, 'fromAccountId') as string,
          toAccountId: str(input, 'toAccountId') as string,
          amount: num(input, 'amount') as number,
          description: str(input, 'description', false),
          transactionDate: str(input, 'transactionDate', false),
        });
      case 'propose_update_transaction': {
        const changes: MovementChanges = {
          amount: num(input, 'amount', false),
          category: oneOf(input, 'category', Object.values(Category), false),
          description: str(input, 'description', false),
          transactionDate: str(input, 'transactionDate', false),
          accountId: str(input, 'accountId', false),
          toAccountId: str(input, 'toAccountId', false),
          recurringExpenseId: str(input, 'recurringExpenseId', false),
          unlinkRecurringExpense: input['unlinkRecurringExpense'] === true,
          tags: strings(input, 'tags'),
        };
        return this.movements.prepareUpdate(
          str(input, 'transactionId') as string,
          changes,
        );
      }
      case 'propose_delete_transaction':
        return this.movements.prepareDelete(
          str(input, 'transactionId') as string,
        );
      default:
        throw new ToolInputError(`Unknown tool ${name}`);
    }
  }
}
