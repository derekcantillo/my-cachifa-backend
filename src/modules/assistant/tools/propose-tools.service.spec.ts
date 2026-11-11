import { BadRequestException } from '@nestjs/common';
import type { CurrentUserService } from '@common/services/current-user.service';
import { ProposalInvalidError } from '../proposals/lib/dto-validation';
import {
  ProposalRejectedError,
  type MovementProposalsService,
  type PreparedProposal,
} from '../proposals/movement-proposals.service';
import type { ProposalsService } from '../proposals/proposals.service';
import { PROPOSE_TOOLS, ProposeToolsService } from './propose-tools.service';
import { ToolInputError } from './read-tools.service';

const PREPARED = {
  kind: 'CREATE_TRANSFER',
  payload: {},
  preview: {
    accounts: [],
    budgets: [],
    accountIds: [],
    days: [],
    warnings: [],
  },
  before: null,
  targetId: null,
  targetUpdatedAt: null,
} as unknown as PreparedProposal;

function setup() {
  const movements = {
    prepareCreate: jest.fn().mockResolvedValue(PREPARED),
    prepareTransfer: jest.fn().mockResolvedValue(PREPARED),
    prepareUpdate: jest.fn().mockResolvedValue(PREPARED),
    prepareDelete: jest.fn().mockResolvedValue(PREPARED),
  };
  const proposals = {
    draftForConversation: jest.fn().mockResolvedValue({ id: 'batch_1' }),
    add: jest.fn().mockResolvedValue({ id: 'prop_1' }),
  };
  const service = new ProposeToolsService(
    {
      getUserId: jest.fn().mockResolvedValue('user_1'),
    } as unknown as CurrentUserService,
    movements as unknown as MovementProposalsService,
    proposals as unknown as ProposalsService,
    [],
  );
  return { service, movements, proposals };
}

describe('PROPOSE_TOOLS', () => {
  it('esquemas estrictos y ordenados, y ninguna herramienta aplica', () => {
    const names = PROPOSE_TOOLS.map((t) => t.name);
    expect(names).toEqual([...names].sort());
    expect(names).toEqual(
      expect.arrayContaining([
        'propose_create_transaction',
        'propose_delete_transaction',
        'propose_transfer',
        'propose_update_transaction',
      ]),
    );
    for (const tool of PROPOSE_TOOLS) {
      expect(tool.strict).toBe(true);
      expect(tool.input_schema.additionalProperties).toBe(false);
      expect([...(tool.input_schema.required ?? [])].sort()).toEqual(
        Object.keys(tool.input_schema.properties ?? {}).sort(),
      );
      expect(tool.name).not.toMatch(/apply|approve|confirm/);
    }
    expect(ProposeToolsService.handles('propose_transfer')).toBe(true);
    expect(ProposeToolsService.handles('get_overview')).toBe(false);
  });
});

describe('ProposeToolsService.execute', () => {
  it('crea la propuesta en el borrador de la conversación y devuelve la vista previa', async () => {
    const { service, movements, proposals } = setup();

    const output = await service.execute('conv_1', 'propose_transfer', {
      fromAccountId: 'a',
      toAccountId: 'b',
      amount: 50_000,
      description: null,
      transactionDate: '2026-11-07',
      reason: 'Pago de tarjeta',
    });

    expect(movements.prepareTransfer).toHaveBeenCalledWith({
      fromAccountId: 'a',
      toAccountId: 'b',
      amount: 50_000,
      description: null,
      transactionDate: '2026-11-07',
    });
    expect(proposals.draftForConversation).toHaveBeenCalledWith(
      'user_1',
      'conv_1',
      expect.any(Date),
    );
    expect(proposals.add).toHaveBeenCalledWith(
      'user_1',
      { id: 'batch_1' },
      PREPARED,
      { reason: 'Pago de tarjeta', origin: 'MODEL' },
    );
    expect(output.batchId).toBe('batch_1');
    expect(output.result).toMatchObject({
      proposalId: 'prop_1',
      status: 'PENDING',
      preview: PREPARED.preview,
    });
    expect(JSON.stringify(output.result)).toMatch(/Nothing was registered/);
  });

  it('cada herramienta llama a su preparación', async () => {
    const { service, movements } = setup();
    const base = { reason: 'r' };

    await service.execute('c', 'propose_create_transaction', {
      ...base,
      type: 'EXPENSE',
      amount: 1,
      category: 'FOOD',
      description: null,
      accountId: null,
      transactionDate: null,
      recurringExpenseId: null,
      tags: null,
    });
    await service.execute('c', 'propose_update_transaction', {
      ...base,
      transactionId: 'tx',
      amount: 5,
      category: null,
      description: null,
      transactionDate: null,
      accountId: null,
      toAccountId: null,
      recurringExpenseId: null,
      unlinkRecurringExpense: null,
      tags: null,
    });
    await service.execute('c', 'propose_delete_transaction', {
      ...base,
      transactionId: 'tx',
    });

    expect(movements.prepareCreate).toHaveBeenCalledTimes(1);
    expect(movements.prepareUpdate).toHaveBeenCalledWith(
      'tx',
      expect.objectContaining({ amount: 5, unlinkRecurringExpense: false }),
    );
    expect(movements.prepareDelete).toHaveBeenCalledWith('tx');
  });

  it.each([
    [
      'DTO inválido',
      new ProposalInvalidError(['amount must be a positive number']),
    ],
    [
      'rechazo de negocio',
      new ProposalRejectedError('Loan movements are managed from /loans'),
    ],
    [
      'fuera de alcance',
      new BadRequestException('This batch is limited to other accounts'),
    ],
  ])('%s: es un error de herramienta para el modelo', async (_name, error) => {
    const { service, movements, proposals } = setup();
    movements.prepareDelete.mockRejectedValue(error);

    await expect(
      service.execute('c', 'propose_delete_transaction', {
        transactionId: 'tx',
        reason: 'r',
      }),
    ).rejects.toThrow(ToolInputError);
    expect(proposals.add).not.toHaveBeenCalled();
  });

  it('las demás familias preparan sus propias herramientas', async () => {
    const family = { prepareFromTool: jest.fn().mockResolvedValue(PREPARED) };
    const service = new ProposeToolsService(
      {
        getUserId: jest.fn().mockResolvedValue('user_1'),
      } as unknown as CurrentUserService,
      {} as MovementProposalsService,
      {
        draftForConversation: jest.fn().mockResolvedValue({ id: 'batch_1' }),
        add: jest.fn().mockResolvedValue({ id: 'prop_1' }),
      } as unknown as ProposalsService,
      [
        {
          tools: [
            { name: 'propose_create_goal', input_schema: { type: 'object' } },
          ],
          family,
        },
      ],
    );

    await service.execute('c', 'propose_create_goal', {
      name: 'Viaje',
      reason: 'r',
    });

    expect(family.prepareFromTool).toHaveBeenCalledWith('propose_create_goal', {
      name: 'Viaje',
      reason: 'r',
    });
  });

  it('rechaza una entrada mal formada y una herramienta desconocida', async () => {
    const { service } = setup();

    await expect(
      service.execute('c', 'propose_transfer', { fromAccountId: 'a' }),
    ).rejects.toThrow(/toAccountId is required/);
    await expect(service.execute('c', 'propose_transfer', 'x')).rejects.toThrow(
      /must be an object/,
    );
    await expect(service.execute('c', 'apply_batch', {})).rejects.toThrow(
      /Unknown tool/,
    );
  });
});
