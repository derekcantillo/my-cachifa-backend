import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  type AssistantBatch,
  type AssistantProposal,
  type AssistantBatchStatus,
  type AssistantProposalStatus,
} from '@prisma/client';
import { CurrentUserService } from '@common/services/current-user.service';
import { PrismaService } from '@modules/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import type { PreparedProposal } from './movement-proposals.service';
import { CHAT_SCOPE, scopeViolation, type BatchScope } from './lib/scope';

/** Drafts that nobody reviews expire (B.5). */
export const DRAFT_TTL_DAYS = 7;
/** H.1: a lot of proposals is a symptom, not a feature. */
export const MAX_PROPOSALS_PER_BATCH = 300;

const DAY_MS = 24 * 60 * 60 * 1000;
const json = (value: unknown) => value as Prisma.InputJsonValue;

export type BatchWithProposals = AssistantBatch & {
  proposals: AssistantProposal[];
};

export interface IProposalResponse {
  id: string;
  batchId: string;
  seq: number;
  kind: string;
  status: AssistantProposalStatus;
  payload: unknown;
  preview: unknown;
  before: unknown;
  targetId: string | null;
  reason: string | null;
  origin: string;
  error: unknown;
  appliedAt: string | null;
  revertedAt: string | null;
}

export interface IBatchSummary {
  id: string;
  source: string;
  status: AssistantBatchStatus;
  title: string;
  conversationId: string | null;
  scope: unknown;
  backupRef: unknown;
  verification: unknown;
  appliedAt: string | null;
  rolledBackAt: string | null;
  expiresAt: string;
  createdAt: string;
  counts: Partial<Record<AssistantProposalStatus, number>> & { total: number };
}

export interface IBatchDetail extends IBatchSummary {
  proposals: IProposalResponse[];
}

export function toProposalResponse(p: AssistantProposal): IProposalResponse {
  return {
    id: p.id,
    batchId: p.batchId,
    seq: p.seq,
    kind: p.kind,
    status: p.status,
    payload: p.payload,
    preview: p.preview,
    before: p.before,
    targetId: p.targetId,
    reason: p.reason,
    origin: p.origin,
    error: p.error,
    appliedAt: p.appliedAt?.toISOString() ?? null,
    revertedAt: p.revertedAt?.toISOString() ?? null,
  };
}

export function toBatchSummary(batch: BatchWithProposals): IBatchSummary {
  const counts: IBatchSummary['counts'] = { total: batch.proposals.length };
  for (const p of batch.proposals)
    counts[p.status] = (counts[p.status] ?? 0) + 1;
  return {
    id: batch.id,
    source: batch.source,
    status: batch.status,
    title: batch.title,
    conversationId: batch.conversationId,
    scope: batch.scope,
    backupRef: batch.backupRef,
    verification: batch.verification,
    appliedAt: batch.appliedAt?.toISOString() ?? null,
    rolledBackAt: batch.rolledBackAt?.toISOString() ?? null,
    expiresAt: batch.expiresAt.toISOString(),
    createdAt: batch.createdAt.toISOString(),
    counts,
  };
}

/** Batches and proposals: create (by the tools), list, read and decide. Never applies. */
@Injectable()
export class ProposalsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly currentUser: CurrentUserService,
    private readonly audit: AuditService,
  ) {}

  /** The open draft of a chat conversation, created on the first proposal. */
  async draftForConversation(
    userId: string,
    conversationId: string,
    now = new Date(),
  ): Promise<AssistantBatch> {
    const existing = await this.prisma.assistantBatch.findFirst({
      where: {
        userId,
        conversationId,
        source: 'CHAT',
        status: { in: ['DRAFT', 'IN_REVIEW'] },
        expiresAt: { gt: now },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (existing) return existing;
    return this.prisma.assistantBatch.create({
      data: {
        userId,
        source: 'CHAT',
        title: `Propuestas del chat del ${now.toISOString().slice(0, 10)}`,
        scope: json(CHAT_SCOPE),
        conversationId,
        expiresAt: new Date(now.getTime() + DRAFT_TTL_DAYS * DAY_MS),
      },
    });
  }

  /** Adds a prepared proposal after checking the batch scope and duplicates. */
  async add(
    userId: string,
    batch: AssistantBatch,
    prepared: PreparedProposal,
    meta: { reason: string | null; origin: 'MODEL' | 'DEREK' },
  ): Promise<AssistantProposal> {
    const violation = scopeViolation(
      batch.scope as unknown as BatchScope,
      prepared.kind,
      prepared.preview.accountIds,
      prepared.preview.days,
    );
    if (violation) throw new BadRequestException(violation);

    const proposals = await this.prisma.assistantProposal.findMany({
      where: { batchId: batch.id },
      select: { seq: true, targetId: true, status: true },
    });
    if (proposals.length >= MAX_PROPOSALS_PER_BATCH) {
      throw new ConflictException(
        `A batch holds at most ${MAX_PROPOSALS_PER_BATCH} proposals`,
      );
    }
    if (
      prepared.targetId &&
      proposals.some(
        (p) =>
          p.targetId === prepared.targetId &&
          !['REJECTED', 'SKIPPED', 'REVERTED'].includes(p.status),
      )
    ) {
      throw new ConflictException(
        'This movement already has a proposal in the batch',
      );
    }
    const seq = proposals.reduce((max, p) => Math.max(max, p.seq), 0) + 1;
    const proposal = await this.prisma.assistantProposal.create({
      data: {
        batchId: batch.id,
        seq,
        kind: prepared.kind,
        payload: json(prepared.payload),
        preview: json(prepared.preview),
        before: prepared.before ? json(prepared.before) : Prisma.DbNull,
        targetId: prepared.targetId,
        targetUpdatedAt: prepared.targetUpdatedAt,
        reason: meta.reason,
        origin: meta.origin,
      },
    });
    await this.audit.record({
      userId,
      actor: 'ASSISTANT',
      action: 'PROPOSAL_CREATED',
      conversationId: batch.conversationId,
      dataScope: { kind: prepared.kind, batchSeq: seq },
    });
    return proposal;
  }

  async list(limit = 20): Promise<IBatchSummary[]> {
    const userId = await this.currentUser.getUserId();
    const batches = await this.prisma.assistantBatch.findMany({
      where: { userId },
      include: { proposals: true },
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 100),
    });
    return batches.map(toBatchSummary);
  }

  async get(id: string): Promise<IBatchDetail> {
    const userId = await this.currentUser.getUserId();
    const batch = await this.findOwned(id, userId);
    return {
      ...toBatchSummary(batch),
      proposals: batch.proposals.map(toProposalResponse),
    };
  }

  /** Derek approves or rejects one proposal. The first decision moves the batch to review. */
  async decide(
    proposalId: string,
    status: 'APPROVED' | 'REJECTED',
    now = new Date(),
  ): Promise<{ proposal: IProposalResponse; batch: IBatchSummary }> {
    const userId = await this.currentUser.getUserId();
    const proposal = await this.prisma.assistantProposal.findFirst({
      where: { id: proposalId, batch: { userId } },
      include: { batch: true },
    });
    if (!proposal) {
      throw new NotFoundException(`Proposal ${proposalId} not found`);
    }
    const { batch } = proposal;
    if (!['DRAFT', 'IN_REVIEW'].includes(batch.status)) {
      throw new ConflictException(
        `The batch is ${batch.status}: it can no longer be reviewed`,
      );
    }
    if (batch.expiresAt <= now) {
      await this.prisma.assistantBatch.update({
        where: { id: batch.id },
        data: { status: 'EXPIRED' },
      });
      throw new ConflictException('The batch expired: ask the assistant again');
    }
    if (!['PENDING', 'APPROVED', 'REJECTED'].includes(proposal.status)) {
      throw new ConflictException(
        `The proposal is ${proposal.status}: its decision cannot change`,
      );
    }
    await this.prisma.$transaction([
      this.prisma.assistantProposal.update({
        where: { id: proposalId },
        data: { status, error: Prisma.DbNull },
      }),
      this.prisma.assistantBatch.update({
        where: { id: batch.id },
        data: { status: 'IN_REVIEW' },
      }),
    ]);
    await this.audit.record({
      userId,
      actor: 'DEREK',
      action: status === 'APPROVED' ? 'PROPOSAL_APPROVED' : 'PROPOSAL_REJECTED',
      conversationId: batch.conversationId,
      dataScope: { kind: proposal.kind, batchSeq: proposal.seq },
    });
    const fresh = await this.findOwned(batch.id, userId);
    return {
      proposal: toProposalResponse(
        fresh.proposals.find((p) => p.id === proposalId) as AssistantProposal,
      ),
      batch: toBatchSummary(fresh),
    };
  }

  /**
   * Approves every PENDING proposal of a batch under review. Proposals that
   * went back to pending because their target changed (`error.stale`) are left
   * for Derek to look at one by one.
   */
  async approveAll(
    batchId: string,
    now = new Date(),
  ): Promise<{ approved: number; skipped: number; batch: IBatchSummary }> {
    const userId = await this.currentUser.getUserId();
    const batch = await this.findOwned(batchId, userId);
    if (!['DRAFT', 'IN_REVIEW'].includes(batch.status)) {
      throw new ConflictException(
        `The batch is ${batch.status}: it can no longer be reviewed`,
      );
    }
    if (batch.expiresAt <= now) {
      await this.prisma.assistantBatch.update({
        where: { id: batch.id },
        data: { status: 'EXPIRED' },
      });
      throw new ConflictException('The batch expired: ask the assistant again');
    }
    const pending = batch.proposals.filter((p) => p.status === 'PENDING');
    const isStale = (p: AssistantProposal) =>
      !!p.error &&
      typeof p.error === 'object' &&
      (p.error as Record<string, unknown>)['stale'] === true;
    const toApprove = pending.filter((p) => !isStale(p));
    await this.prisma.$transaction([
      this.prisma.assistantProposal.updateMany({
        where: { id: { in: toApprove.map((p) => p.id) } },
        data: { status: 'APPROVED' },
      }),
      this.prisma.assistantBatch.update({
        where: { id: batch.id },
        data: { status: 'IN_REVIEW' },
      }),
    ]);
    await this.audit.record({
      userId,
      actor: 'DEREK',
      action: 'PROPOSAL_APPROVED',
      conversationId: batch.conversationId,
      dataScope: { approved: toApprove.length, all: true },
    });
    const fresh = await this.findOwned(batch.id, userId);
    return {
      approved: toApprove.length,
      skipped: pending.length - toApprove.length,
      batch: toBatchSummary(fresh),
    };
  }

  async findOwned(id: string, userId: string): Promise<BatchWithProposals> {
    const batch = await this.prisma.assistantBatch.findFirst({
      where: { id, userId },
      include: { proposals: { orderBy: { seq: 'asc' } } },
    });
    if (!batch) throw new NotFoundException(`Batch ${id} not found`);
    return batch;
  }
}
