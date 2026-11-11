import { BadRequestException, ConflictException } from '@nestjs/common';
import { AccountType, Prisma } from '@prisma/client';
import type { CurrentUserService } from '@common/services/current-user.service';
import type { AccountsService } from '@modules/accounts/accounts.service';
import type { InstitutionsService } from '@modules/institutions/institutions.service';
import type { PrismaService } from '@modules/prisma/prisma.service';
import { ToolInputError } from '../../tools/read-tools.service';
import { ProposalInvalidError } from '../lib/dto-validation';
import { PreviewService } from './preview.service';
import { ProductProposalsService, PRODUCT_TOOLS } from './products.handler';

const T0 = new Date('2026-11-01T10:00:00Z');
const T1 = new Date('2026-11-09T10:00:00Z');

function card(overrides: Record<string, unknown> = {}) {
  return {
    id: 'visa',
    userId: 'user_1',
    name: 'TC VISA',
    type: AccountType.CREDIT_CARD,
    institutionId: null,
    hasDebitCard: false,
    cardLast4: null,
    creditLimit: new Prisma.Decimal(4_300_000),
    statementDay: 30,
    paymentDueDay: 15,
    defaultMonthlyRate: null,
    initialBalance: new Prisma.Decimal(0),
    initialBalanceDate: null,
    updatedAt: T0,
    ...overrides,
  };
}

function setup() {
  const store = {
    account: card(),
    institution: { id: 'inst', name: 'Bancolombia', updatedAt: T0 },
  };
  const prisma = {
    account: {
      findFirst: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(where.id === store.account.id ? store.account : null),
      ),
    },
    financialInstitution: {
      findFirst: jest.fn(
        ({ where }: { where: { id?: string; name?: { equals: string } } }) => {
          if (where.name) {
            return Promise.resolve(
              where.name.equals.toLowerCase() ===
                store.institution.name.toLowerCase()
                ? store.institution
                : null,
            );
          }
          return Promise.resolve(
            where.id === store.institution.id ? store.institution : null,
          );
        },
      ),
    },
  };
  const accounts = {
    create: jest
      .fn()
      .mockResolvedValue({ id: 'acc_new', updatedAt: T1.toISOString() }),
    update: jest.fn((id: string, dto: Record<string, unknown>) => {
      Object.assign(store.account, dto, { updatedAt: T1 });
      return Promise.resolve({});
    }),
    removeUnused: jest.fn().mockResolvedValue(undefined),
  };
  const institutions = {
    create: jest
      .fn()
      .mockResolvedValue({ id: 'inst_new', updatedAt: T1.toISOString() }),
    update: jest.fn((id: string, dto: { name: string }) => {
      store.institution = {
        ...store.institution,
        name: dto.name,
        updatedAt: T1,
      };
      return Promise.resolve({ id, updatedAt: T1.toISOString() });
    }),
    remove: jest.fn().mockResolvedValue(undefined),
  };
  const currentUser = { getUserId: jest.fn().mockResolvedValue('user_1') };
  const preview = new PreviewService(
    prisma as unknown as PrismaService,
    currentUser as unknown as CurrentUserService,
    {} as AccountsService,
    {} as never,
  );
  const handler = new ProductProposalsService(
    prisma as unknown as PrismaService,
    currentUser as unknown as CurrentUserService,
    accounts as unknown as AccountsService,
    institutions as unknown as InstitutionsService,
    preview,
  );
  return { handler, accounts, institutions, store };
}

const accountInput = (overrides: Record<string, unknown> = {}) => ({
  institutionId: null,
  hasDebitCard: null,
  cardLast4: null,
  creditLimit: null,
  statementDay: null,
  paymentDueDay: null,
  defaultMonthlyRate: null,
  reason: 'r',
  ...overrides,
});

describe('PRODUCT_TOOLS', () => {
  it('herramientas estrictas y sin borrar cuentas', () => {
    expect(PRODUCT_TOOLS.map((t) => t.name)).toEqual([
      'propose_create_institution',
      'propose_rename_institution',
      'propose_create_account',
      'propose_update_account',
    ]);
    for (const tool of PRODUCT_TOOLS) {
      expect(tool.strict).toBe(true);
      expect(tool.input_schema.required).toContain('reason');
    }
  });
});

describe('ProductProposalsService — preparar', () => {
  it('crear una cuenta valida con CreateAccountDto y no escribe', async () => {
    const { handler, accounts } = setup();

    const prepared = await handler.prepareFromTool(
      'propose_create_account',
      accountInput({
        name: 'Nequi',
        type: 'DIGITAL_WALLET',
        hasDebitCard: true,
      }),
    );

    expect(prepared).toMatchObject({
      kind: 'CREATE_ACCOUNT',
      payload: { name: 'Nequi', type: 'DIGITAL_WALLET', hasDebitCard: true },
    });
    expect(prepared.preview.changes).toContainEqual({
      field: 'name',
      before: null,
      after: 'Nequi',
    });
    expect(accounts.create).not.toHaveBeenCalled();
  });

  it.each([
    [{ name: 'X', type: 'DEBIT_CARD' }, ToolInputError],
    [{ name: '', type: 'CASH' }, ToolInputError],
    [{ name: 'X', type: 'CASH', statementDay: 40 }, ProposalInvalidError],
    [{ name: 'X', type: 'CASH', institutionId: 'ghost' }, Error],
  ])('rechaza una cuenta inválida: %o', async (overrides, error) => {
    const { handler } = setup();

    await expect(
      handler.prepareFromTool(
        'propose_create_account',
        accountInput(overrides),
      ),
    ).rejects.toThrow(error);
  });

  it('editar una tarjeta guarda la versión que vio y el antes de cada campo', async () => {
    const { handler } = setup();

    const prepared = await handler.prepareFromTool(
      'propose_update_account',
      accountInput({
        accountId: 'visa',
        name: null,
        type: null,
        creditLimit: 5_000_000,
      }),
    );

    expect(prepared.payload).toEqual({
      targetId: 'visa',
      changes: { creditLimit: 5_000_000 },
    });
    expect(prepared.preview.changes).toEqual([
      { field: 'creditLimit', before: 4_300_000, after: 5_000_000 },
    ]);
    expect(prepared.targetUpdatedAt).toEqual(T0);
  });

  it('una entidad con un nombre que ya existe no se propone', async () => {
    const { handler } = setup();

    await expect(
      handler.prepareFromTool('propose_create_institution', {
        name: 'BANCOLOMBIA',
        reason: 'r',
      }),
    ).rejects.toThrow(/already an institution/);
  });
});

describe('ProductProposalsService — aplicar y deshacer', () => {
  it('editar y deshacer: restaura solo los campos que cambiaron', async () => {
    const { handler, accounts, store } = setup();
    const prepared = await handler.prepareFromTool(
      'propose_update_account',
      accountInput({ accountId: 'visa', name: 'VISA Oro', type: null }),
    );

    const applied = await handler.apply(prepared);
    const reverted = await handler.revert({ ...prepared, ...applied });

    expect(applied.inverse).toEqual({
      op: 'RESTORE_ACCOUNT',
      id: 'visa',
      fields: { name: 'TC VISA' },
    });
    expect(reverted.ok).toBe(true);
    expect(accounts.update).toHaveBeenLastCalledWith('visa', {
      name: 'TC VISA',
    });
    expect(store.account.name).toBe('TC VISA');
  });

  it('deshacer una edición que Derek cambió después: conflicto', async () => {
    const { handler, accounts, store } = setup();
    const prepared = await handler.prepareFromTool(
      'propose_update_account',
      accountInput({ accountId: 'visa', name: 'VISA Oro', type: null }),
    );
    const applied = await handler.apply(prepared);
    store.account.updatedAt = new Date('2026-11-10T00:00:00Z');

    const reverted = await handler.revert({ ...prepared, ...applied });

    expect(reverted.ok).toBe(false);
    expect(accounts.update).toHaveBeenCalledTimes(1);
  });

  it('deshacer una cuenta creada solo la borra si nada la usa', async () => {
    const { handler, accounts } = setup();
    const prepared = await handler.prepareFromTool(
      'propose_create_account',
      accountInput({ name: 'Nequi', type: 'DIGITAL_WALLET' }),
    );
    const applied = await handler.apply(prepared);
    expect(applied.inverse).toEqual({
      op: 'REMOVE_UNUSED_ACCOUNT',
      id: 'acc_new',
    });

    accounts.removeUnused.mockRejectedValueOnce(
      new ConflictException(
        'This account already has movements, installment plans or loans: it cannot be deleted',
      ),
    );
    const blocked = await handler.revert({ ...prepared, ...applied });
    const done = await handler.revert({ ...prepared, ...applied });

    expect(blocked.ok).toBe(false);
    expect(JSON.stringify(blocked)).toMatch(/cannot be deleted/);
    expect(done.ok).toBe(true);
  });

  it('entidad: crear/borrar y renombrar/volver, con el 400 del servicio como conflicto', async () => {
    const { handler, institutions } = setup();
    const created = await handler.apply(
      await handler.prepareFromTool('propose_create_institution', {
        name: 'Nu',
        reason: 'r',
      }),
    );
    institutions.remove.mockRejectedValueOnce(
      new BadRequestException('La entidad tiene 1 producto'),
    );

    await expect(
      handler.revert({
        kind: 'CREATE_INSTITUTION',
        payload: {},
        before: null,
        targetId: 'inst_new',
        targetUpdatedAt: null,
        inverse: created.inverse,
      }),
    ).resolves.toMatchObject({ ok: false });

    const rename = await handler.prepareFromTool('propose_rename_institution', {
      institutionId: 'inst',
      name: 'Bancolombia S.A.',
      reason: 'r',
    });
    const renamed = await handler.apply(rename);
    await expect(
      handler.revert({ ...rename, ...renamed }),
    ).resolves.toMatchObject({ ok: true });
    expect(institutions.update).toHaveBeenLastCalledWith('inst', {
      name: 'Bancolombia',
    });
  });

  it('currentVersion: la de la cuenta o entidad que se edita; nada para crear', async () => {
    const { handler } = setup();

    await expect(
      handler.currentVersion({
        kind: 'UPDATE_ACCOUNT',
        payload: {},
        before: null,
        targetId: 'visa',
        targetUpdatedAt: T0,
      }),
    ).resolves.toEqual(T0);
    await expect(
      handler.currentVersion({
        kind: 'UPDATE_ACCOUNT',
        payload: {},
        before: null,
        targetId: 'ghost',
        targetUpdatedAt: T0,
      }),
    ).resolves.toBeNull();
    await expect(
      handler.currentVersion({
        kind: 'CREATE_ACCOUNT',
        payload: {},
        before: null,
        targetId: null,
        targetUpdatedAt: null,
      }),
    ).resolves.toBeUndefined();
  });
});
