import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { CurrentUserService } from '@common/services/current-user.service';
import type { AccountsService } from '@modules/accounts/accounts.service';
import type { PrismaService } from '@modules/prisma/prisma.service';
import type { AuditEntry, AuditService } from '../audit/audit.service';
import {
  BACKUP_MISSING_MESSAGE,
  type BackupCheckService,
} from '../backup/backup-check.service';
import { APPLY_GROUP_SIZE, ApplyEngineService } from './apply-engine.service';
import type { AppliedProposal, RevertResult } from './handlers/handler.types';
import type { ProposalHandlersService } from './handlers/proposal-handlers.service';
import { ProposalsService } from './proposals.service';

// A fake world: an in-memory batch store and a "bank" of balances in cents.
// The movement service is scripted per proposal; everything else is real.
const USER = 'user_1';
const NOW = new Date('2026-11-08T15:00:00Z');
const ACCOUNT = 'savings';

interface Row {
  id: string;
  batchId: string;
  seq: number;
  kind: string;
  status: string;
  payload: Record<string, unknown>;
  preview: unknown;
  before: unknown;
  targetId: string | null;
  targetUpdatedAt: Date | null;
  inverse: unknown;
  applyOrder: number | null;
  reason: string | null;
  origin: string;
  error: unknown;
  appliedAt: Date | null;
  revertedAt: Date | null;
}

interface Script {
  /** Effect on the account in cents, as the movement service would report it. */
  cents: number;
  /** Extra cents the "database" moves that the effect does not explain (a leak). */
  leak?: number;
  /** Throws instead of applying. */
  fail?: Error;
  /** `revert` answer. */
  revert?: RevertResult;
}

function world(
  rows: {
    seq: number;
    kind?: string;
    status?: string;
    script: Script;
    date?: string;
    payload?: Record<string, unknown>;
    before?: unknown;
    updatedAt?: Date;
  }[],
  options: { batchStatus?: string; backup?: boolean; expiresAt?: Date } = {},
) {
  const bank = new Map<string, number>([[ACCOUNT, 1_000_000_00]]);
  const scripts = new Map<string, Script>();
  const reverted: string[] = [];
  const audit: AuditEntry[] = [];
  const txns = new Map<string, Date>();

  const store: { batch: Record<string, unknown>; rows: Row[] } = {
    batch: {
      id: 'batch_1',
      userId: USER,
      source: 'CHAT',
      status: options.batchStatus ?? 'IN_REVIEW',
      title: 'Test',
      scope: {},
      conversationId: 'conv_1',
      backupRef: null,
      verification: null,
      appliedAt: null,
      rolledBackAt: null,
      expiresAt: options.expiresAt ?? new Date('2026-11-15T15:00:00Z'),
      createdAt: NOW,
      updatedAt: NOW,
    },
    rows: rows.map((r) => {
      const id = `p${r.seq}`;
      scripts.set(id, r.script);
      if (r.updatedAt) txns.set(`tx${r.seq}`, r.updatedAt);
      return {
        id,
        batchId: 'batch_1',
        seq: r.seq,
        kind: r.kind ?? 'CREATE_TRANSACTION',
        status: r.status ?? 'APPROVED',
        payload: r.payload ?? {
          transactionDate: r.date ?? '2026-11-05T17:00:00.000Z',
        },
        preview: {
          accountIds: [ACCOUNT],
          days: [],
          accounts: [],
          budgets: [],
          warnings: [],
        },
        before: r.before ?? null,
        targetId:
          r.kind && r.kind !== 'CREATE_TRANSACTION' ? `tx${r.seq}` : null,
        targetUpdatedAt: r.updatedAt ?? null,
        inverse: null,
        applyOrder: null,
        reason: null,
        origin: 'MODEL',
        error: null,
        appliedAt: null,
        revertedAt: null,
      };
    }),
  };

  const clean = (data: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(data).map(([k, v]) => [k, v === Prisma.DbNull ? null : v]),
    );
  const matches = (
    where: Record<string, unknown>,
    target: Record<string, unknown>,
  ) =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'userId') return true;
      if (v && typeof v === 'object' && 'in' in v) {
        return (v as { in: unknown[] }).in.includes(target[k]);
      }
      return target[k] === v;
    });

  const prisma = {
    assistantBatch: {
      findFirst: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(
          where.id === store.batch['id']
            ? {
                ...store.batch,
                proposals: store.rows
                  .map((r) => ({ ...r }))
                  .sort((a, b) => a.seq - b.seq),
              }
            : null,
        ),
      ),
      updateMany: jest.fn(
        ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          if (!matches(where, store.batch))
            return Promise.resolve({ count: 0 });
          Object.assign(store.batch, clean(data));
          return Promise.resolve({ count: 1 });
        },
      ),
      update: jest.fn(({ data }: { data: Record<string, unknown> }) => {
        Object.assign(store.batch, clean(data));
        return Promise.resolve(store.batch);
      }),
    },
    assistantProposal: {
      update: jest.fn(
        ({
          where,
          data,
        }: {
          where: { id: string };
          data: Record<string, unknown>;
        }) => {
          const row = store.rows.find((r) => r.id === where.id) as Row;
          Object.assign(row, clean(data));
          return Promise.resolve(row);
        },
      ),
      updateMany: jest.fn(
        ({
          where,
          data,
        }: {
          where: { id: { in: string[] } };
          data: Record<string, unknown>;
        }) => {
          for (const row of store.rows.filter((r) =>
            where.id.in.includes(r.id),
          )) {
            Object.assign(row, clean(data));
          }
          return Promise.resolve({ count: where.id.in.length });
        },
      ),
      findFirst: jest.fn(({ where }: { where: { id: string } }) => {
        const row = store.rows.find((r) => r.id === where.id);
        return Promise.resolve(
          row ? { ...row, batch: { ...store.batch } } : null,
        );
      }),
    },
    $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
  };

  const movements = {
    apply: jest.fn((proposal: { id: string }): Promise<AppliedProposal> => {
      const script = scripts.get(proposal.id) as Script;
      if (script.fail) return Promise.reject(script.fail);
      bank.set(
        ACCOUNT,
        (bank.get(ACCOUNT) ?? 0) + script.cents + (script.leak ?? 0),
      );
      return Promise.resolve({
        targetId: `real_${proposal.id}`,
        targetUpdatedAt: NOW,
        inverse: { op: 'REMOVE', id: `real_${proposal.id}` },
        effects: { [ACCOUNT]: script.cents },
      });
    }),
    revert: jest.fn((proposal: { id: string }): Promise<RevertResult> => {
      const script = scripts.get(proposal.id) as Script;
      const result = script.revert ?? {
        ok: true,
        targetId: null,
        targetUpdatedAt: null,
      };
      if (result.ok) reverted.push(proposal.id);
      return Promise.resolve(result);
    }),
  };
  // Stale check: what the handler says the target looks like now.
  Object.assign(movements, {
    currentVersion: jest.fn(
      (proposal: { kind: string; targetId: string | null }) => {
        if (proposal.kind === 'CREATE_TRANSACTION')
          return Promise.resolve(undefined);
        return Promise.resolve(txns.get(proposal.targetId as string) ?? null);
      },
    ),
  });
  const handlers = { for: jest.fn(() => movements) };
  const accounts = {
    getBalances: jest.fn(() =>
      Promise.resolve(
        [...bank].map(([id, cents]) => ({
          account: { id },
          currentBalance: new Prisma.Decimal(cents).div(100),
        })),
      ),
    ),
  };
  const backupCheck = {
    assertToday: jest.fn(() => {
      if (options.backup === false)
        throw new ConflictException(BACKUP_MISSING_MESSAGE);
      return { day: '2026-11-08', source: 'MARKER', sha256: 'abc' };
    }),
  };
  const auditService = {
    record: jest.fn((entry: AuditEntry) => {
      audit.push(entry);
      return Promise.resolve();
    }),
  };
  const currentUser = { getUserId: jest.fn().mockResolvedValue(USER) };
  const proposals = new ProposalsService(
    prisma as unknown as PrismaService,
    currentUser as unknown as CurrentUserService,
    auditService as unknown as AuditService,
  );
  const engine = new ApplyEngineService(
    prisma as unknown as PrismaService,
    currentUser as unknown as CurrentUserService,
    proposals,
    handlers as unknown as ProposalHandlersService,
    accounts as unknown as AccountsService,
    backupCheck as unknown as BackupCheckService,
    auditService as unknown as AuditService,
  );
  const status = (seq: number) => store.rows.find((r) => r.seq === seq)?.status;
  return {
    engine,
    proposals,
    store,
    bank,
    movements,
    reverted,
    audit,
    status,
    prisma,
  };
}

const ok = (cents: number): Script => ({ cents });

describe('ApplyEngineService.apply', () => {
  it('aplica solo lo aprobado, guarda la inversa y verifica el saldo', async () => {
    const w = world([
      { seq: 1, script: ok(-50_000_00) },
      { seq: 2, script: ok(200_000_00) },
      { seq: 3, status: 'REJECTED', script: ok(-1) },
      { seq: 4, status: 'PENDING', script: ok(-1) },
    ]);

    const result = await w.engine.apply('batch_1', NOW);

    expect(result.status).toBe('APPLIED');
    expect(w.movements.apply).toHaveBeenCalledTimes(2);
    expect(w.status(1)).toBe('APPLIED');
    expect(w.status(3)).toBe('REJECTED');
    expect(w.status(4)).toBe('PENDING');
    expect(w.bank.get(ACCOUNT)).toBe(1_000_000_00 + 150_000_00);
    const first = result.proposals[0];
    expect(first).toMatchObject({ status: 'APPLIED', targetId: 'real_p1' });
    expect(w.store.rows[0]?.inverse).toEqual({ op: 'REMOVE', id: 'real_p1' });
    expect(result.verification).toEqual([
      {
        group: 1,
        applied: 2,
        ok: true,
        accounts: [
          {
            id: ACCOUNT,
            expectedCents: 1_150_000_00,
            actualCents: 1_150_000_00,
          },
        ],
      },
    ]);
    expect(result.backupRef).toEqual({
      day: '2026-11-08',
      source: 'MARKER',
      sha256: 'abc',
    });
    expect(w.audit.map((a) => a.action)).toContain('BATCH_APPLIED');
  });

  it('exige el respaldo del día y no toca nada sin él', async () => {
    const w = world([{ seq: 1, script: ok(-1) }], { backup: false });

    await expect(w.engine.apply('batch_1', NOW)).rejects.toThrow(
      BACKUP_MISSING_MESSAGE,
    );
    expect(w.movements.apply).not.toHaveBeenCalled();
    expect(w.store.batch['status']).toBe('IN_REVIEW');
  });

  it.each([
    ['borrador sin aprobar', { batchStatus: 'DRAFT' }, ConflictException],
    ['ya aplicado', { batchStatus: 'APPLIED' }, ConflictException],
    [
      'vencido',
      { expiresAt: new Date('2026-11-01T00:00:00Z') },
      ConflictException,
    ],
  ])('rechaza aplicar un lote %s', async (_name, options, error) => {
    const w = world([{ seq: 1, script: ok(-1) }], options);

    await expect(w.engine.apply('batch_1', NOW)).rejects.toThrow(error);
    expect(w.movements.apply).not.toHaveBeenCalled();
  });

  it('sin propuestas aprobadas: 400', async () => {
    const w = world([{ seq: 1, status: 'PENDING', script: ok(-1) }]);

    await expect(w.engine.apply('batch_1', NOW)).rejects.toThrow(
      BadRequestException,
    );
  });

  it('el salario va primero y luego por fecha', async () => {
    const w = world([
      { seq: 1, date: '2026-11-05T17:00:00.000Z', script: ok(-1_00) },
      {
        seq: 2,
        date: '2026-11-28T17:00:00.000Z',
        script: ok(1_00),
        payload: {
          type: 'INCOME',
          category: 'SALARY',
          transactionDate: '2026-11-28T17:00:00.000Z',
        },
      },
      { seq: 3, date: '2026-11-02T17:00:00.000Z', script: ok(-2_00) },
    ]);

    await w.engine.apply('batch_1', NOW);

    expect(w.movements.apply.mock.calls.map(([p]) => p.id)).toEqual([
      'p2',
      'p3',
      'p1',
    ]);
  });

  it('si el saldo no cuadra tras un grupo, se detiene y queda parcial', async () => {
    const rows = Array.from({ length: APPLY_GROUP_SIZE + 5 }, (_, i) => ({
      seq: i + 1,
      date: `2026-10-${String((i % 28) + 1).padStart(2, '0')}T17:00:00.000Z`,
      // The second group leaks 1 peso more than its effects explain.
      script: i === APPLY_GROUP_SIZE ? { cents: -100, leak: -100 } : ok(-100),
    }));
    const w = world(rows);

    const result = await w.engine.apply('batch_1', NOW);

    // Group 1 (25) passed; group 2 (the remaining 5) is checked as a whole and is off.
    expect(result.status).toBe('PARTIALLY_APPLIED');
    expect(result.verification).toMatchObject([
      { group: 1, applied: APPLY_GROUP_SIZE, ok: true },
      {
        group: 2,
        applied: 5,
        ok: false,
        accounts: [
          {
            expectedCents: 1_000_000_00 - 100 * 30,
            actualCents: 1_000_000_00 - 100 * 30 - 100,
          },
        ],
      },
    ]);
    expect(w.movements.apply).toHaveBeenCalledTimes(APPLY_GROUP_SIZE + 5);
    expect(w.store.rows.filter((r) => r.status === 'APPLIED')).toHaveLength(30);
    expect(w.audit.find((a) => a.action === 'APPLY_FAILED')).toMatchObject({
      errorCode: 'BALANCE_MISMATCH',
    });
  });

  it('un grupo con saldo distinto impide que empiece el siguiente', async () => {
    const rows = Array.from({ length: APPLY_GROUP_SIZE * 2 }, (_, i) => ({
      seq: i + 1,
      date: `2026-10-${String((i % 28) + 1).padStart(2, '0')}T17:00:00.000Z`,
      script: i === 3 ? { cents: -100, leak: -100 } : ok(-100),
    }));
    const w = world(rows);

    const result = await w.engine.apply('batch_1', NOW);

    expect(result.status).toBe('PARTIALLY_APPLIED');
    expect(result.verification).toHaveLength(1);
    expect(w.movements.apply).toHaveBeenCalledTimes(APPLY_GROUP_SIZE);
    expect(w.store.rows.filter((r) => r.status === 'APPROVED')).toHaveLength(
      APPLY_GROUP_SIZE,
    );
  });

  it('si una propuesta falla, la marca, se detiene y deja lo anterior aplicado', async () => {
    const w = world([
      { seq: 1, script: ok(-100) },
      { seq: 2, script: { cents: 0, fail: new ConflictException('locked') } },
      { seq: 3, script: ok(-100) },
    ]);

    const result = await w.engine.apply('batch_1', NOW);

    expect(result.status).toBe('PARTIALLY_APPLIED');
    expect(w.status(1)).toBe('APPLIED');
    expect(w.status(2)).toBe('FAILED');
    expect(w.store.rows[1]?.error).toEqual({ status: 409, message: 'locked' });
    expect(w.status(3)).toBe('APPROVED');
  });

  it('si falla la primera, el lote queda FAILED', async () => {
    const w = world([
      { seq: 1, script: { cents: 0, fail: new Error('boom') } },
    ]);

    const result = await w.engine.apply('batch_1', NOW);

    expect(result.status).toBe('FAILED');
    expect(w.store.rows[0]?.error).toEqual({
      status: null,
      message: 'Unexpected error applying the proposal',
    });
  });

  it('si un movimiento cambió desde que se propuso, no aplica nada y vuelve a revisión', async () => {
    const proposedAt = new Date('2026-11-08T10:00:00Z');
    const w = world([
      { seq: 1, script: ok(-100) },
      {
        seq: 2,
        kind: 'UPDATE_TRANSACTION',
        script: ok(-100),
        updatedAt: proposedAt,
        before: { id: 'tx2' },
      },
    ]);
    // Derek edited it after the assistant looked at it.
    w.store.rows[1].targetUpdatedAt = new Date('2026-11-08T09:00:00Z');

    await expect(w.engine.apply('batch_1', NOW)).rejects.toThrow(
      /changed since/,
    );

    expect(w.movements.apply).not.toHaveBeenCalled();
    expect(w.store.batch['status']).toBe('IN_REVIEW');
    expect(w.status(2)).toBe('PENDING');
    expect(w.store.rows[1]?.error).toMatchObject({ stale: true });
    expect(w.status(1)).toBe('APPROVED');
  });

  it('dos aplicaciones a la vez: la segunda recibe 409', async () => {
    const w = world([{ seq: 1, script: ok(-100) }]);
    w.prisma.assistantBatch.updateMany.mockResolvedValueOnce({ count: 0 });

    await expect(w.engine.apply('batch_1', NOW)).rejects.toThrow(
      'already being applied',
    );
    expect(w.movements.apply).not.toHaveBeenCalled();
  });
});

describe('ApplyEngineService.rollback', () => {
  async function applied() {
    const w = world([
      { seq: 1, date: '2026-11-01T17:00:00.000Z', script: ok(-100) },
      { seq: 2, date: '2026-11-02T17:00:00.000Z', script: ok(-200) },
      { seq: 3, date: '2026-11-03T17:00:00.000Z', script: ok(-300) },
    ]);
    await w.engine.apply('batch_1', NOW);
    return w;
  }

  it('deshace del más nuevo al más viejo y no pide respaldo', async () => {
    const w = await applied();
    w.engine['backup'].assertToday = jest.fn(() => {
      throw new Error('undo must not check the backup');
    });

    const result = await w.engine.rollback('batch_1');

    expect(w.reverted).toEqual(['p3', 'p2', 'p1']);
    expect(result.status).toBe('ROLLED_BACK');
    expect(result.rolledBackAt).not.toBeNull();
    expect(result.proposals.map((p) => p.status)).toEqual([
      'REVERTED',
      'REVERTED',
      'REVERTED',
    ]);
  });

  it('se detiene ante el primer conflicto y deja lo anterior intacto', async () => {
    const w = await applied();
    const conflict: RevertResult = { ok: false, conflict: 'edited by Derek' };
    // p3 undoes fine, p2 conflicts, p1 is never touched.
    w.movements.revert.mockImplementation((p: { id: string }) => {
      if (p.id === 'p2') return Promise.resolve(conflict);
      w.reverted.push(p.id);
      return Promise.resolve({
        ok: true,
        targetId: null,
        targetUpdatedAt: null,
      });
    });

    const result = await w.engine.rollback('batch_1');

    expect(w.reverted).toEqual(['p3']);
    expect(result.status).toBe('PARTIALLY_APPLIED');
    expect(result.proposals.map((p) => p.status)).toEqual([
      'APPLIED',
      'REVERT_CONFLICT',
      'REVERTED',
    ]);
    expect(w.store.rows[1]?.error).toEqual({ message: 'edited by Derek' });
    expect(w.audit.find((a) => a.action === 'BATCH_REVERTED')).toMatchObject({
      errorCode: 'REVERT_CONFLICT',
    });
  });

  it('un lote sin aplicar no se deshace', async () => {
    const w = world([{ seq: 1, script: ok(-1) }]);

    await expect(w.engine.rollback('batch_1')).rejects.toThrow(
      ConflictException,
    );
  });
});

describe('ProposalsService.approveAll', () => {
  it('aprueba lo pendiente, salta lo que quedó obsoleto y no aplica nada', async () => {
    const w = world(
      [
        { seq: 1, status: 'PENDING', script: ok(-1) },
        { seq: 2, status: 'PENDING', script: ok(-1) },
        { seq: 3, status: 'REJECTED', script: ok(-1) },
      ],
      { batchStatus: 'DRAFT' },
    );
    w.store.rows[1].error = { stale: true };

    const result = await w.proposals.approveAll('batch_1', NOW);

    expect(result).toMatchObject({
      approved: 1,
      skipped: 1,
      batch: { status: 'IN_REVIEW' },
    });
    expect([w.status(1), w.status(2), w.status(3)]).toEqual([
      'APPROVED',
      'PENDING',
      'REJECTED',
    ]);
    expect(w.movements.apply).not.toHaveBeenCalled();
  });

  it('no aprueba en un lote ya aplicado', async () => {
    const w = world([{ seq: 1, status: 'APPLIED', script: ok(-1) }], {
      batchStatus: 'APPLIED',
    });

    await expect(w.proposals.approveAll('batch_1', NOW)).rejects.toThrow(
      ConflictException,
    );
  });
});

describe('ProposalsService.decide', () => {
  it('aprobar o rechazar mueve el lote a revisión; nada se aplica', async () => {
    const w = world([{ seq: 1, status: 'PENDING', script: ok(-1) }], {
      batchStatus: 'DRAFT',
    });

    const approved = await w.proposals.decide('p1', 'APPROVED', NOW);
    expect(approved.proposal.status).toBe('APPROVED');
    expect(approved.batch.status).toBe('IN_REVIEW');
    const rejected = await w.proposals.decide('p1', 'REJECTED', NOW);
    expect(rejected.proposal.status).toBe('REJECTED');
    expect(w.movements.apply).not.toHaveBeenCalled();
    expect(w.audit.map((a) => a.action)).toEqual([
      'PROPOSAL_APPROVED',
      'PROPOSAL_REJECTED',
    ]);
  });

  it('no se decide sobre un lote ya aplicado ni vencido', async () => {
    const applied = world([{ seq: 1, status: 'APPLIED', script: ok(-1) }], {
      batchStatus: 'APPLIED',
    });
    await expect(
      applied.proposals.decide('p1', 'REJECTED', NOW),
    ).rejects.toThrow(ConflictException);

    const expired = world([{ seq: 1, status: 'PENDING', script: ok(-1) }], {
      batchStatus: 'DRAFT',
      expiresAt: new Date('2026-11-01T00:00:00Z'),
    });
    await expect(
      expired.proposals.decide('p1', 'APPROVED', NOW),
    ).rejects.toThrow(/expired/);
    expect(expired.store.batch['status']).toBe('EXPIRED');
  });

  it('404 con una propuesta que no existe', async () => {
    const w = world([]);

    await expect(w.proposals.decide('nope', 'APPROVED', NOW)).rejects.toThrow(
      NotFoundException,
    );
  });
});
