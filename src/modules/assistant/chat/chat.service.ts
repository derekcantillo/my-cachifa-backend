import {
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type Anthropic from '@anthropic-ai/sdk';
import { Prisma, type AssistantConversation } from '@prisma/client';
import type { AppConfig } from '@config/configuration';
import { toFinancialCalendarDate } from '@common/utils/period.util';
import { CurrentUserService } from '@common/services/current-user.service';
import { formatCalendarDate } from '@modules/accounts/lib/credit-card';
import { PrismaService } from '@modules/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import {
  BudgetGuardService,
  type BudgetStatus,
} from '../budget/budget-guard.service';
import {
  AssistantLlmClient,
  LlmUnavailableError,
  type LlmResponse,
} from '../llm/llm-client';
import { costMicroUsd } from '../llm/pricing';
import type { Pseudonymizer, PseudonymMap } from '../privacy/pseudonymizer';
import { KnowledgeService } from '../knowledge/knowledge.service';
import { MemoryService } from '../memory/memory.service';
import { PrivacyService } from '../privacy/privacy.service';
import {
  PROPOSE_TOOLS,
  ProposeToolsService,
} from '../tools/propose-tools.service';
import {
  READ_TOOLS,
  ReadToolsService,
  ToolInputError,
  type ToolOutput,
} from '../tools/read-tools.service';
import { verifyNumbers } from './number-grounding';
import {
  CHAT_SYSTEM_PROMPT,
  GROUNDING_RETRY_PREFIX,
  groundingRetryMessage,
} from './system-prompt';

/** Read tools and proposal tools, sorted by name so the cached prefix never changes. */
export const CHAT_TOOLS = [...READ_TOOLS, ...PROPOSE_TOOLS].sort((a, b) =>
  a.name.localeCompare(b.name),
);

/** B.3: chat limits per call and per message. */
export const CHAT_MAX_TOKENS = 8_000;
export const MAX_TOOL_ROUNDS = 8;
export const MAX_GROUNDING_RETRIES = 1;
/** Derek's messages per conversation: past this, open a new one (bounds cost). */
export const MAX_MESSAGES_PER_CONVERSATION = 40;
/** J.5. */
export const CONVERSATION_TTL_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

export type ReplyStatus =
  | 'OK'
  /** Some figures could not be traced to a tool result even after one retry. */
  | 'UNVERIFIED_FIGURES'
  /** The model declined to answer (`stop_reason: refusal`). */
  | 'REFUSED'
  /** Cut at `max_tokens`. */
  | 'TRUNCATED'
  /** More than 8 tool rounds. */
  | 'TOOL_LIMIT';

/** What the web shows; stored with tokens, revealed when read. */
export interface ChatTurn {
  role: 'DEREK' | 'ASSISTANT';
  text: string;
  at: string;
  status?: ReplyStatus;
  unverifiedFigures?: string[];
  toolsUsed?: string[];
}

export interface IConversationResponse {
  id: string;
  turns: ChatTurn[];
  expiresAt: string;
  createdAt: string;
}

export interface IChatReply {
  conversationId: string;
  reply: {
    text: string;
    status: ReplyStatus;
    unverifiedFigures: string[];
    toolsUsed: string[];
  };
  /** Proposals the assistant added this turn (nothing is applied: Derek reviews the batch). */
  proposals: { batchId: string; created: number } | null;
  usage: { turnCostUsd: number; budget: BudgetStatus };
}

export interface ChatContext {
  /** Screen of the web, e.g. "gastos". */
  screen?: string;
  /** Period Derek is looking at. */
  periodId?: string;
}

const FALLBACK_TEXT: Record<
  Exclude<ReplyStatus, 'OK' | 'UNVERIFIED_FIGURES'>,
  string
> = {
  REFUSED: 'No pude responder esto. Prueba a reformular la pregunta.',
  TRUNCATED: '(La respuesta quedó incompleta.)',
  TOOL_LIMIT:
    'Necesité demasiadas consultas para responder esto. Prueba con una pregunta más concreta (una cuenta, un período).',
};

const asJson = (value: unknown) => value as Prisma.InputJsonValue;

function textOf(content: Anthropic.ContentBlock[]): string {
  return content
    .filter((block): block is Anthropic.TextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('\n\n')
    .trim();
}

/**
 * Everything the figures may come from: Derek's messages, the app context and
 * every tool result of the conversation. Never the model's own answers, and
 * never the verifier's retry notes (they list the bad figures).
 */
function groundingSources(messages: Anthropic.MessageParam[]): unknown[] {
  const sources: unknown[] = [];
  for (const message of messages) {
    if (message.role === 'assistant') continue;
    if (typeof message.content === 'string') {
      if (!message.content.startsWith(GROUNDING_RETRY_PREFIX)) {
        sources.push(message.content);
      }
      continue;
    }
    for (const block of message.content) {
      if (block.type === 'text') {
        if (!block.text.startsWith(GROUNDING_RETRY_PREFIX)) {
          sources.push(block.text);
        }
      } else if (block.type === 'tool_result') {
        sources.push(block.content);
      }
    }
  }
  return sources;
}

/** Tool calls left without a result would break the next request. */
function closeToolCalls(
  content: Anthropic.ContentBlock[],
  reason: string,
): Anthropic.MessageParam | null {
  const calls = content.filter(
    (block): block is Anthropic.ToolUseBlock => block.type === 'tool_use',
  );
  if (calls.length === 0) return null;
  return {
    role: 'user',
    content: calls.map((call) => ({
      type: 'tool_result' as const,
      tool_use_id: call.id,
      content: reason,
      is_error: true,
    })),
  };
}

/**
 * Read-only chat (phase 1): a manual tool loop over `ReadToolsService`, with
 * pseudonymized data, spending caps, the number-grounding verifier and an
 * audit row per model call and per tool read. A turn is all or nothing: if
 * the model fails halfway, nothing of it is stored.
 */
@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly currentUser: CurrentUserService,
    private readonly llm: AssistantLlmClient,
    private readonly tools: ReadToolsService,
    private readonly proposeTools: ProposeToolsService,
    private readonly privacy: PrivacyService,
    private readonly audit: AuditService,
    private readonly budget: BudgetGuardService,
    private readonly config: ConfigService<AppConfig, true>,
    private readonly memory: MemoryService,
    knowledge: KnowledgeService,
  ) {
    // Frozen once: the persona plus the short app rules, cached with the tools.
    this.systemPrompt = `${CHAT_SYSTEM_PROMPT}\n\n${knowledge.alwaysBlock()}`;
  }

  private readonly systemPrompt: string;

  async createConversation(now = new Date()): Promise<IConversationResponse> {
    const userId = await this.currentUser.getUserId();
    const conversation = await this.prisma.assistantConversation.create({
      data: {
        userId,
        expiresAt: new Date(now.getTime() + CONVERSATION_TTL_DAYS * DAY_MS),
      },
    });
    await this.audit.record({
      userId,
      actor: 'DEREK',
      action: 'CONVERSATION_CREATED',
      conversationId: conversation.id,
    });
    return this.toResponse(conversation, null);
  }

  async getConversation(id: string): Promise<IConversationResponse> {
    const userId = await this.currentUser.getUserId();
    const conversation = await this.findLive(id, userId);
    const pseudonymizer = await this.privacy.pseudonymizerFor(
      userId,
      conversation.pseudonyms as PseudonymMap,
    );
    return this.toResponse(conversation, pseudonymizer);
  }

  async sendMessage(
    id: string,
    text: string,
    context: ChatContext = {},
    now = new Date(),
  ): Promise<IChatReply> {
    const userId = await this.currentUser.getUserId();
    const conversation = await this.findLive(id, userId);
    const turns = conversation.turns as unknown as ChatTurn[];
    if (
      turns.filter((turn) => turn.role === 'DEREK').length >=
      MAX_MESSAGES_PER_CONVERSATION
    ) {
      throw new ConflictException(
        'Esta conversación ya es muy larga: abre una nueva.',
      );
    }
    if (!this.llm.available) {
      throw new ServiceUnavailableException(
        'El asistente no está configurado: falta ANTHROPIC_API_KEY.',
      );
    }

    const model = this.config.get('assistant', { infer: true }).models.chat;
    const pseudonymizer = await this.privacy.pseudonymizerFor(
      userId,
      conversation.pseudonyms as PseudonymMap,
    );
    const messages = [
      ...(conversation.messages as unknown as Anthropic.MessageParam[]),
    ];
    // What CashifAI remembers goes once, at the start of the conversation
    // (pseudonymized like everything else), so the cached prefix grows only once.
    const memoryBlock =
      messages.length === 0 ? await this.memoryBlock(pseudonymizer) : null;
    messages.push({
      role: 'user',
      content: [
        ...(memoryBlock ? [{ type: 'text' as const, text: memoryBlock }] : []),
        {
          type: 'text',
          text: pseudonymizer.text(this.contextBlock(context, now)),
        },
        { type: 'text', text: pseudonymizer.text(text) },
      ],
    });
    await this.audit.record({
      userId,
      actor: 'DEREK',
      action: 'MESSAGE_RECEIVED',
      conversationId: id,
      dataScope: { characters: text.length },
    });

    const toolsUsed: string[] = [];
    const proposed = { batchId: null as string | null, created: 0 };
    let turnCost = 0;
    let toolRounds = 0;
    let groundingRetries = 0;
    let status: ReplyStatus = 'OK';
    let answer = '';
    let unverified: string[] = [];

    for (;;) {
      await this.budget.assertCanCall(userId, model, CHAT_MAX_TOKENS, id, now);
      const response = await this.callModel(userId, id, model, messages);
      turnCost += response.cost;
      const message = response.llm.message;
      messages.push({ role: 'assistant', content: message.content });

      if (message.stop_reason === 'tool_use') {
        if (toolRounds >= MAX_TOOL_ROUNDS) {
          await this.audit.record({
            userId,
            actor: 'SYSTEM',
            action: 'TOOL_ROUNDS_EXCEEDED',
            conversationId: id,
          });
          const closing = closeToolCalls(
            message.content,
            'Tool round limit reached: answer with what you have.',
          );
          if (closing) messages.push(closing);
          status = 'TOOL_LIMIT';
          answer = [textOf(message.content), FALLBACK_TEXT.TOOL_LIMIT]
            .filter(Boolean)
            .join('\n\n');
          break;
        }
        toolRounds += 1;
        messages.push(
          await this.runTools(
            userId,
            id,
            message.content,
            pseudonymizer,
            toolsUsed,
            proposed,
          ),
        );
        continue;
      }

      // Anything else ends the turn; first, no tool call may stay open.
      const closing = closeToolCalls(message.content, 'Not executed.');
      if (closing) messages.push(closing);
      answer = textOf(message.content);

      if (message.stop_reason === 'refusal') {
        await this.audit.record({
          userId,
          actor: 'ASSISTANT',
          action: 'REFUSAL',
          conversationId: id,
          errorCode: message.stop_details?.category ?? null,
        });
        status = 'REFUSED';
        answer = FALLBACK_TEXT.REFUSED;
        break;
      }
      if (message.stop_reason === 'max_tokens') {
        status = 'TRUNCATED';
        answer = [answer, FALLBACK_TEXT.TRUNCATED].filter(Boolean).join('\n\n');
        break;
      }

      const check = verifyNumbers(answer, groundingSources(messages));
      if (check.ok) break;
      await this.audit.record({
        userId,
        actor: 'SYSTEM',
        action: 'GROUNDING_FAILED',
        conversationId: id,
        dataScope: {
          figuresChecked: check.checked,
          figuresUnverified: check.unverified.length,
          retry: groundingRetries < MAX_GROUNDING_RETRIES,
        },
      });
      if (groundingRetries >= MAX_GROUNDING_RETRIES) {
        status = 'UNVERIFIED_FIGURES';
        unverified = check.unverified;
        break;
      }
      groundingRetries += 1;
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: groundingRetryMessage(check.unverified) },
        ],
      });
    }

    const at = now.toISOString();
    const newTurns: ChatTurn[] = [
      ...turns,
      { role: 'DEREK', text: pseudonymizer.text(text), at },
      {
        role: 'ASSISTANT',
        text: answer,
        at: new Date().toISOString(),
        status,
        unverifiedFigures: unverified,
        toolsUsed,
      },
    ];
    await this.prisma.assistantConversation.update({
      where: { id },
      data: {
        messages: asJson(messages),
        turns: asJson(newTurns),
        pseudonyms: asJson(pseudonymizer.map),
      },
    });

    return {
      conversationId: id,
      reply: {
        text: pseudonymizer.reveal(answer),
        status,
        unverifiedFigures: unverified.map((figure) =>
          pseudonymizer.reveal(figure),
        ),
        toolsUsed,
      },
      proposals: proposed.batchId
        ? { batchId: proposed.batchId, created: proposed.created }
        : null,
      usage: {
        turnCostUsd: Math.round(turnCost / 100) / 10_000,
        budget: await this.budget.status(userId),
      },
    };
  }

  /** J.5: conversations are deleted 30 days after they were opened (cron in conversation-purge.cron.ts). */
  async purgeExpired(now = new Date()): Promise<number> {
    const { count } = await this.prisma.assistantConversation.deleteMany({
      where: { expiresAt: { lt: now } },
    });
    if (count > 0) {
      const userId = await this.currentUser.getUserId();
      await this.audit.record({
        userId,
        actor: 'SYSTEM',
        action: 'CONVERSATIONS_EXPIRED',
        dataScope: { conversations: count },
      });
    }
    return count;
  }

  /** ACTIVE memory entries as a `<memory>` block, or `null` if there are none. */
  private async memoryBlock(
    pseudonymizer: Pseudonymizer,
  ): Promise<string | null> {
    const entries = await this.memory.active();
    if (entries.length === 0) return null;
    const lines = entries.map(
      (entry) => `- [${entry.kind}] ${pseudonymizer.text(entry.text)}`,
    );
    return `<memory>\nWhat Derek approved for you to remember (use it to classify and to advise; it may be outdated: ask if it matters):\n${lines.join('\n')}\n</memory>`;
  }

  private contextBlock(context: ChatContext, now: Date): string {
    const lines = [
      `today: ${formatCalendarDate(toFinancialCalendarDate(now))} (America/Bogota)`,
      ...(context.screen ? [`screen: ${context.screen}`] : []),
      ...(context.periodId ? [`periodId: ${context.periodId}`] : []),
    ];
    return `<context>\n${lines.join('\n')}\n</context>`;
  }

  private async callModel(
    userId: string,
    conversationId: string,
    model: string,
    messages: Anthropic.MessageParam[],
  ): Promise<{ llm: LlmResponse; cost: number }> {
    let response: LlmResponse;
    try {
      response = await this.llm.create({
        model,
        system: this.systemPrompt,
        tools: CHAT_TOOLS,
        messages,
        maxTokens: CHAT_MAX_TOKENS,
        effort: 'low',
      });
    } catch (error) {
      if (error instanceof LlmUnavailableError) {
        await this.audit.record({
          userId,
          actor: 'SYSTEM',
          action: 'MODEL_ERROR',
          conversationId,
          model,
          errorCode: error.code,
        });
        this.logger.warn(`Model call failed: ${error.code}`);
        throw new ServiceUnavailableException(
          'La IA no está disponible ahora. El termómetro y el resto de la app siguen funcionando.',
        );
      }
      throw error;
    }
    const usage = response.message.usage;
    const tokens = {
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
      cacheReadTokens: usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
    };
    const cost = costMicroUsd(response.message.model, tokens);
    await this.audit.record({
      userId,
      actor: 'ASSISTANT',
      action: 'MODEL_CALL',
      conversationId,
      model: response.message.model,
      ...tokens,
      costMicroUsd: cost,
      requestId: response.requestId,
      stopReason: response.message.stop_reason,
      durationMs: response.durationMs,
    });
    return { llm: response, cost };
  }

  /** Runs every tool call of the turn and returns all results in one message. */
  private async runTools(
    userId: string,
    conversationId: string,
    content: Anthropic.ContentBlock[],
    pseudonymizer: Pseudonymizer,
    toolsUsed: string[],
    proposed: { batchId: string | null; created: number },
  ): Promise<Anthropic.MessageParam> {
    const calls = content.filter(
      (block): block is Anthropic.ToolUseBlock => block.type === 'tool_use',
    );
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const call of calls) {
      toolsUsed.push(call.name);
      try {
        let output: ToolOutput;
        if (ProposeToolsService.handles(call.name)) {
          // The model wrote tokens (PERSONA_1…) in the text: store the real values.
          output = await this.proposeTools.execute(
            conversationId,
            call.name,
            pseudonymizer.revealDeep(call.input),
          );
          if (output.batchId) {
            proposed.batchId = output.batchId;
            proposed.created += 1;
          }
        } else {
          output = await this.tools.execute(call.name, call.input);
        }
        results.push({
          type: 'tool_result',
          tool_use_id: call.id,
          content: JSON.stringify(pseudonymizer.value(output.result)),
        });
        await this.audit.record({
          userId,
          actor: 'ASSISTANT',
          action: 'TOOL_READ',
          conversationId,
          toolName: call.name,
          dataScope: output.scope,
        });
      } catch (error) {
        const known =
          error instanceof ToolInputError || error instanceof HttpException;
        if (!known) throw error;
        results.push({
          type: 'tool_result',
          tool_use_id: call.id,
          content: pseudonymizer.text(error.message),
          is_error: true,
        });
        await this.audit.record({
          userId,
          actor: 'ASSISTANT',
          action: 'TOOL_ERROR',
          conversationId,
          toolName: call.name,
          errorCode:
            error instanceof HttpException
              ? `HTTP_${error.getStatus()}`
              : 'INPUT',
        });
      }
    }
    return { role: 'user', content: results };
  }

  private async findLive(
    id: string,
    userId: string,
  ): Promise<AssistantConversation> {
    const conversation = await this.prisma.assistantConversation.findFirst({
      where: { id, userId, expiresAt: { gt: new Date() } },
    });
    if (!conversation) {
      throw new NotFoundException(`Conversation ${id} not found`);
    }
    return conversation;
  }

  private toResponse(
    conversation: AssistantConversation,
    pseudonymizer: Pseudonymizer | null,
  ): IConversationResponse {
    const reveal = (text: string) =>
      pseudonymizer ? pseudonymizer.reveal(text) : text;
    return {
      id: conversation.id,
      turns: (conversation.turns as unknown as ChatTurn[]).map((turn) => ({
        ...turn,
        text: reveal(turn.text),
        ...(turn.unverifiedFigures
          ? { unverifiedFigures: turn.unverifiedFigures.map(reveal) }
          : {}),
      })),
      expiresAt: conversation.expiresAt.toISOString(),
      createdAt: conversation.createdAt.toISOString(),
    };
  }
}
