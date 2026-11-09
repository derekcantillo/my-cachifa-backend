import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@modules/prisma/prisma.service';

export type AuditActor = 'DEREK' | 'ASSISTANT' | 'SYSTEM';

export type AuditAction =
  | 'CONVERSATION_CREATED'
  | 'MESSAGE_RECEIVED'
  | 'MODEL_CALL'
  | 'MODEL_ERROR'
  | 'TOOL_READ'
  | 'TOOL_ERROR'
  | 'BUDGET_BLOCKED'
  | 'GROUNDING_FAILED'
  | 'TOOL_ROUNDS_EXCEEDED'
  | 'REFUSAL'
  | 'CONVERSATIONS_EXPIRED'
  | 'PROPOSAL_CREATED'
  | 'PROPOSAL_APPROVED'
  | 'PROPOSAL_REJECTED'
  | 'BATCH_APPLIED'
  | 'APPLY_FAILED'
  | 'BATCH_REVERTED';

/**
 * Only metadata: ids, kinds, counts, tokens, cost. Never message text,
 * amounts or descriptions (B.8, H.4). `dataScope` says what kind of data was
 * sent, not the data.
 */
export interface AuditEntry {
  userId: string;
  actor: AuditActor;
  action: AuditAction;
  conversationId?: string | null;
  toolName?: string | null;
  dataScope?: Record<string, number | string | boolean> | null;
  model?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  costMicroUsd?: number | null;
  requestId?: string | null;
  stopReason?: string | null;
  errorCode?: string | null;
  durationMs?: number | null;
}

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private readonly prisma: PrismaService) {}

  async record(entry: AuditEntry): Promise<void> {
    await this.prisma.assistantAuditLog.create({
      data: {
        ...entry,
        dataScope: entry.dataScope ?? Prisma.DbNull,
      },
    });
    this.logger.log(
      `${entry.action}${entry.toolName ? ` ${entry.toolName}` : ''}${
        entry.conversationId ? ` conv=${entry.conversationId}` : ''
      }${entry.costMicroUsd ? ` cost=${entry.costMicroUsd}µ$` : ''}`,
    );
  }

  /** Σ cost (µ$) of the model calls since `from`. */
  async costSince(userId: string, from: Date): Promise<number> {
    const result = await this.prisma.assistantAuditLog.aggregate({
      where: { userId, at: { gte: from } },
      _sum: { costMicroUsd: true },
    });
    return result._sum.costMicroUsd ?? 0;
  }

  async callsSince(userId: string, from: Date): Promise<number> {
    return this.prisma.assistantAuditLog.count({
      where: { userId, action: 'MODEL_CALL', at: { gte: from } },
    });
  }
}
