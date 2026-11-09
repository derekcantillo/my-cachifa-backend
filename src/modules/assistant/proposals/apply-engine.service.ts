import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Prisma, type AssistantProposal } from '@prisma/client';
import { CurrentUserService } from '@common/services/current-user.service';
import { AccountsService } from '@modules/accounts/accounts.service';
import { TransactionsService } from '@modules/expenses/transactions.service';
import { PrismaService } from '@modules/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { BackupCheckService } from '../backup/backup-check.service';
import { sortForApply } from './lib/apply-order';
import type { Effects } from './lib/balance-effect';
import {
  MovementProposalsService,
  type ProposalPreview,
} from './movement-proposals.service';
import { ProposalsService, type IBatchDetail } from './proposals.service';

/** The balance is checked after every group of this many proposals (C.7). */
export const APPLY_GROUP_SIZE = 25;

const json = (value: unknown) => value as Prisma.InputJsonValue;
const cents = (value: Prisma.Decimal) => Math.round(value.toNumber() * 100);

export interface GroupVerification {
  group: number;
  applied: number;
  ok: boolean;
  accounts: { id: string; expectedCents: number; actualCents: number }[];
}

/**
 * Applies the proposals Derek approved, with the same services the API uses,
 * and undoes them. Not the model: this is plain code, started by an endpoint.
 *
 * There is no single database transaction for the whole batch (each service
 * runs its own), so it goes in groups of 25: after each group the real balance
 * of every account touched must equal the balance before plus the effects of
 * what was applied. If not, or if a proposal fails, it stops right there and
 * the batch is `PARTIALLY_APPLIED` (or `FAILED` if nothing was applied); what
 * is already applied can be undone.
 */
@Injectable()
export class ApplyEngineService {
  private readonly logger = new Logger(ApplyEngineService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly currentUser: CurrentUserService,
    private readonly proposals: ProposalsService,
    private readonly movements: MovementProposalsService,
    private readonly transactions: TransactionsService,
    private readonly accounts: AccountsService,
    private readonly backup: BackupCheckService,
    private readonly audit: AuditService,
  ) {}

  async apply(batchId: string, now = new Date()): Promise<IBatchDetail> {
    const userId = await this.currentUser.getUserId();
    const batch = await this.proposals.findOwned(batchId, userId);

    if (batch.status === 'DRAFT' || batch.status === 'IN_REVIEW') {
      if (batch.expiresAt <= now) {
        await this.prisma.assistantBatch.update({
          where: { id: batchId },
          data: { status: 'EXPIRED' },
        });
        throw new ConflictException(
          'The batch expired: ask the assistant again',
        );
      }
    }
    if (batch.status !== 'IN_REVIEW') {
      throw new ConflictException(
        batch.status === 'DRAFT'
          ? 'Approve at least one proposal before applying'
          : `The batch is ${batch.status}: it cannot be applied`,
      );
    }
    const approved = batch.proposals.filter((p) => p.status === 'APPROVED');
    if (approved.length === 0) {
      throw new BadRequestException('There is no approved proposal to apply');
    }

    // Today's backup, as the container sees it (B.6). Undoing does not need one.
    const backupRef = this.backup.assertToday(now);
    await this.assertNothingChanged(approved);

    const claimed = await this.prisma.assistantBatch.updateMany({
      where: { id: batchId, userId, status: 'IN_REVIEW' },
      data: { status: 'APPLYING', backupRef: json(backupRef) },
    });
    if (claimed.count === 0) {
      throw new ConflictException('The batch is already being applied');
    }

    const verification: GroupVerification[] = [];
    const ordered = sortForApply(approved);
    let order = 0;
    let appliedCount = 0;
    let stopped: string | null = null;

    for (
      let start = 0;
      start < ordered.length && !stopped;
      start += APPLY_GROUP_SIZE
    ) {
      const group = ordered.slice(start, start + APPLY_GROUP_SIZE);
      const touched = [
        ...new Set(
          group.flatMap(
            (p) => (p.preview as unknown as ProposalPreview).accountIds,
          ),
        ),
      ];
      const expected = await this.balances(touched);
      let appliedInGroup = 0;

      for (const proposal of group) {
        try {
          const result = await this.movements.apply(proposal);
          order += 1;
          appliedInGroup += 1;
          appliedCount += 1;
          this.addEffects(expected, result.effects);
          await this.prisma.assistantProposal.update({
            where: { id: proposal.id },
            data: {
              status: 'APPLIED',
              targetId: result.targetId,
              targetUpdatedAt: result.targetUpdatedAt,
              inverse: json(result.inverse),
              applyOrder: order,
              appliedAt: new Date(),
              error: Prisma.DbNull,
            },
          });
        } catch (error) {
          stopped = `Proposal ${proposal.seq} failed`;
          await this.prisma.assistantProposal.update({
            where: { id: proposal.id },
            data: { status: 'FAILED', error: json(this.describe(error)) },
          });
          break;
        }
      }

      const actual = await this.balances(touched);
      const accounts = touched.map((id) => ({
        id,
        expectedCents: expected.get(id) ?? 0,
        actualCents: actual.get(id) ?? 0,
      }));
      const ok = accounts.every((a) => a.expectedCents === a.actualCents);
      verification.push({
        group: verification.length + 1,
        applied: appliedInGroup,
        ok,
        accounts,
      });
      if (!ok && !stopped) {
        stopped = `The balance of group ${verification.length} does not match`;
      }
    }

    const status =
      !stopped && appliedCount === approved.length
        ? 'APPLIED'
        : appliedCount === 0
          ? 'FAILED'
          : 'PARTIALLY_APPLIED';
    await this.prisma.assistantBatch.update({
      where: { id: batchId },
      data: {
        status,
        verification: json(verification),
        appliedAt: appliedCount > 0 ? new Date() : null,
      },
    });
    await this.audit.record({
      userId,
      actor: 'DEREK',
      action: status === 'APPLIED' ? 'BATCH_APPLIED' : 'APPLY_FAILED',
      conversationId: batch.conversationId,
      errorCode: stopped
        ? verification.some((v) => !v.ok)
          ? 'BALANCE_MISMATCH'
          : 'PROPOSAL_FAILED'
        : null,
      dataScope: {
        approved: approved.length,
        applied: appliedCount,
        groups: verification.length,
      },
    });
    return this.proposals.get(batchId);
  }

  /** Undoes the batch from the newest applied proposal to the oldest; stops at the first conflict. */
  async rollback(batchId: string): Promise<IBatchDetail> {
    const userId = await this.currentUser.getUserId();
    const batch = await this.proposals.findOwned(batchId, userId);
    if (!['APPLIED', 'PARTIALLY_APPLIED'].includes(batch.status)) {
      throw new ConflictException(
        `The batch is ${batch.status}: there is nothing to undo`,
      );
    }
    const claimed = await this.prisma.assistantBatch.updateMany({
      where: {
        id: batchId,
        userId,
        status: { in: ['APPLIED', 'PARTIALLY_APPLIED'] },
      },
      data: { status: 'ROLLING_BACK' },
    });
    if (claimed.count === 0) {
      throw new ConflictException('The batch is already being undone');
    }

    const toUndo = batch.proposals
      .filter((p) => p.status === 'APPLIED' || p.status === 'REVERT_CONFLICT')
      .sort(
        (a, b) => (b.applyOrder ?? 0) - (a.applyOrder ?? 0) || b.seq - a.seq,
      );
    let conflict = false;
    for (const proposal of toUndo) {
      const result = await this.movements.revert(proposal);
      if (!result.ok) {
        conflict = true;
        await this.prisma.assistantProposal.update({
          where: { id: proposal.id },
          data: {
            status: 'REVERT_CONFLICT',
            error: json({ message: result.conflict }),
          },
        });
        break;
      }
      await this.prisma.assistantProposal.update({
        where: { id: proposal.id },
        data: {
          status: 'REVERTED',
          revertedAt: new Date(),
          targetId: result.targetId,
          targetUpdatedAt: result.targetUpdatedAt,
          error: Prisma.DbNull,
        },
      });
    }

    await this.prisma.assistantBatch.update({
      where: { id: batchId },
      data: conflict
        ? { status: 'PARTIALLY_APPLIED' }
        : { status: 'ROLLED_BACK', rolledBackAt: new Date() },
    });
    await this.audit.record({
      userId,
      actor: 'DEREK',
      action: 'BATCH_REVERTED',
      conversationId: batch.conversationId,
      errorCode: conflict ? 'REVERT_CONFLICT' : null,
      dataScope: { proposals: toUndo.length },
    });
    return this.proposals.get(batchId);
  }

  /**
   * Updates and deletes were proposed against a version of the movement. If it
   * changed since (Derek edited it, another batch touched it), nothing is
   * applied: the stale proposals go back to pending with a note and the batch
   * stays in review.
   */
  private async assertNothingChanged(
    approved: AssistantProposal[],
  ): Promise<void> {
    const stale: AssistantProposal[] = [];
    for (const proposal of approved) {
      if (
        !['UPDATE_TRANSACTION', 'DELETE_TRANSACTION'].includes(proposal.kind)
      ) {
        continue;
      }
      try {
        const current = await this.transactions.findOne(
          proposal.targetId as string,
        );
        if (
          !proposal.targetUpdatedAt ||
          new Date(current.updatedAt).getTime() !==
            proposal.targetUpdatedAt.getTime()
        ) {
          stale.push(proposal);
        }
      } catch {
        stale.push(proposal);
      }
    }
    if (stale.length === 0) return;
    await this.prisma.assistantProposal.updateMany({
      where: { id: { in: stale.map((p) => p.id) } },
      data: {
        status: 'PENDING',
        error: json({
          stale: true,
          message:
            'The movement changed after this was proposed: review it again',
        }),
      },
    });
    throw new ConflictException(
      `${stale.length} movement(s) changed since they were proposed (proposals ${stale
        .map((p) => p.seq)
        .join(', ')}): review them again`,
    );
  }

  /** `account id → balance in cents` (the real one, from the movements). */
  private async balances(ids: string[]): Promise<Map<string, number>> {
    const userId = await this.currentUser.getUserId();
    const all = await this.accounts.getBalances(userId);
    return new Map(
      all
        .filter(({ account }) => ids.includes(account.id))
        .map(({ account, currentBalance }) => [
          account.id,
          cents(currentBalance),
        ]),
    );
  }

  private addEffects(expected: Map<string, number>, effects: Effects): void {
    for (const [id, delta] of Object.entries(effects)) {
      if (expected.has(id)) expected.set(id, (expected.get(id) ?? 0) + delta);
    }
  }

  private describe(error: unknown): { status: number | null; message: string } {
    if (error instanceof HttpException) {
      return { status: error.getStatus(), message: error.message };
    }
    this.logger.error('Unexpected error applying a proposal', error);
    return { status: null, message: 'Unexpected error applying the proposal' };
  }
}
