import { Category, Prisma } from '@prisma/client';
import type { CurrentUserService } from '@common/services/current-user.service';
import type { PrismaService } from '@modules/prisma/prisma.service';
import type { RecurringExpensesService } from '@modules/recurring-expenses/recurring-expenses.service';
import { ProposalInvalidError } from '../lib/dto-validation';
import { PreviewService } from './preview.service';
import { RecurringProposalsService } from './recurring.handler';

const T0 = new Date('2026-11-01T10:00:00Z');
const T1 = new Date('2026-11-09T10:00:00Z');

function setup(linked = 0) {
  const store = {
    expense: {
      id: 're_1',
      userId: 'user_1',
      name: 'Internet',
      category: Category.SERVICES,
      estimatedAmount: new Prisma.Decimal(80_000),
      isAmountFixed: true,
      dayOfMonth: 5,
      active: true,
      updatedAt: T0,
    },
  };
  const prisma = {
    recurringExpense: {
      findFirst: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(where.id === store.expense.id ? store.expense : null),
      ),
    },
    transaction: { count: jest.fn().mockResolvedValue(linked) },
  };
  const recurring = {
    create: jest
      .fn()
      .mockResolvedValue({ id: 're_new', updatedAt: T1.toISOString() }),
    update: jest.fn((id: string, dto: Record<string, unknown>) => {
      Object.assign(store.expense, dto, { updatedAt: T1 });
      return Promise.resolve({});
    }),
    remove: jest.fn().mockResolvedValue(undefined),
  };
  const currentUser = { getUserId: jest.fn().mockResolvedValue('user_1') };
  const handler = new RecurringProposalsService(
    prisma as unknown as PrismaService,
    currentUser as unknown as CurrentUserService,
    recurring as unknown as RecurringExpensesService,
    new PreviewService(
      prisma as never,
      currentUser as never,
      {} as never,
      {} as never,
    ),
  );
  return { handler, recurring, store };
}

const update = (overrides: Record<string, unknown>) => ({
  recurringExpenseId: 're_1',
  name: null,
  category: null,
  estimatedAmount: null,
  isAmountFixed: null,
  dayOfMonth: null,
  active: null,
  reason: 'r',
  ...overrides,
});

describe('RecurringProposalsService', () => {
  it('crear: valida con el DTO y avisa que cambia la base del presupuesto', async () => {
    const { handler, recurring } = setup();

    const prepared = await handler.prepareFromTool(
      'propose_create_recurring_expense',
      {
        name: 'Arriendo',
        category: 'HOUSING',
        estimatedAmount: 1_650_000,
        isAmountFixed: true,
        dayOfMonth: 1,
        active: null,
        reason: 'r',
      },
    );

    expect(prepared.payload).toEqual({
      name: 'Arriendo',
      category: 'HOUSING',
      estimatedAmount: 1_650_000,
      isAmountFixed: true,
      dayOfMonth: 1,
    });
    expect(prepared.preview.warnings[0]).toMatch(/budget base/);
    expect(recurring.create).not.toHaveBeenCalled();
    await expect(
      handler.prepareFromTool('propose_create_recurring_expense', {
        name: 'X',
        category: 'FOOD',
        estimatedAmount: 1,
        isAmountFixed: null,
        dayOfMonth: 40,
        active: null,
        reason: 'r',
      }),
    ).rejects.toThrow(ProposalInvalidError);
  });

  it('desactivar y deshacer: vuelve a activo', async () => {
    const { handler, recurring, store } = setup();
    const prepared = await handler.prepareFromTool(
      'propose_update_recurring_expense',
      update({ active: false }),
    );
    expect(prepared.preview.summary).toBe('Desactivar el gasto fijo Internet');

    const applied = await handler.apply(prepared);
    expect(store.expense.active).toBe(false);
    const reverted = await handler.revert({ ...prepared, ...applied });

    expect(applied.inverse).toEqual({
      op: 'RESTORE_RECURRING_EXPENSE',
      id: 're_1',
      fields: { active: true },
    });
    expect(reverted.ok).toBe(true);
    expect(recurring.update).toHaveBeenLastCalledWith('re_1', { active: true });
  });

  it('editado después: conflicto al deshacer', async () => {
    const { handler, store } = setup();
    const prepared = await handler.prepareFromTool(
      'propose_update_recurring_expense',
      update({ estimatedAmount: 90_000 }),
    );
    const applied = await handler.apply(prepared);
    store.expense.updatedAt = new Date('2026-11-10T00:00:00Z');

    await expect(
      handler.revert({ ...prepared, ...applied }),
    ).resolves.toMatchObject({ ok: false });
  });

  it('deshacer uno creado: lo borra, salvo que ya tenga movimientos cruzados', async () => {
    const created = {
      kind: 'CREATE_RECURRING_EXPENSE',
      payload: {},
      before: null,
      targetId: 're_new',
      targetUpdatedAt: T1,
      inverse: { op: 'DELETE_RECURRING_EXPENSE', id: 're_new' },
    };
    const free = setup(0);
    await expect(free.handler.revert(created)).resolves.toMatchObject({
      ok: true,
    });
    expect(free.recurring.remove).toHaveBeenCalledWith('re_new');

    const used = setup(2);
    await expect(used.handler.revert(created)).resolves.toMatchObject({
      ok: false,
    });
    expect(used.recurring.remove).not.toHaveBeenCalled();
  });

  it('sin cambios no se propone; currentVersion solo para editar', async () => {
    const { handler } = setup();

    await expect(
      handler.prepareFromTool('propose_update_recurring_expense', update({})),
    ).rejects.toThrow(/Nothing to change/);
    await expect(
      handler.currentVersion({
        kind: 'UPDATE_RECURRING_EXPENSE',
        payload: {},
        before: null,
        targetId: 're_1',
        targetUpdatedAt: T0,
      }),
    ).resolves.toEqual(T0);
    await expect(
      handler.currentVersion({
        kind: 'CREATE_RECURRING_EXPENSE',
        payload: {},
        before: null,
        targetId: null,
        targetUpdatedAt: null,
      }),
    ).resolves.toBeUndefined();
  });
});
