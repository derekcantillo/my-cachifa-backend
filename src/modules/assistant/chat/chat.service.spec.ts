import {
  HttpException,
  HttpStatus,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type Anthropic from '@anthropic-ai/sdk';
import type { AppConfig } from '@config/configuration';
import type { CurrentUserService } from '@common/services/current-user.service';
import type { PrismaService } from '@modules/prisma/prisma.service';
import type { AuditEntry, AuditService } from '../audit/audit.service';
import type { BudgetGuardService } from '../budget/budget-guard.service';
import {
  FakeLlmClient,
  textBlock,
  toolUseBlock,
  type FakeStep,
} from '../llm/fake-llm.client';
import {
  AssistantLlmClient,
  LlmUnavailableError,
  type LlmRequest,
} from '../llm/llm-client';
import {
  Pseudonymizer,
  type PseudonymizerRules,
} from '../privacy/pseudonymizer';
import type { KnowledgeService } from '../knowledge/knowledge.service';
import type { MemoryService } from '../memory/memory.service';
import type { PrivacyService } from '../privacy/privacy.service';
import { ProposeToolsService } from '../tools/propose-tools.service';
import {
  READ_TOOLS,
  ToolInputError,
  type ReadToolsService,
  type ToolOutput,
} from '../tools/read-tools.service';
import {
  CHAT_TOOLS,
  ChatService,
  MAX_TOOL_ROUNDS,
  type ChatTurn,
} from './chat.service';
import { CHAT_SYSTEM_PROMPT } from './system-prompt';

// Synthetic data only.
const USER_ID = 'user_1';
const CONV_ID = 'conv_1';
const NOW = new Date('2026-11-08T15:00:00Z');
const RULES: PseudonymizerRules = {
  ownerNames: ['Ana María Rojas Prieto'],
  ownPhones: ['3001112233'],
  knownPeople: ['Carlos Pérez'],
};

const HEALTH_RESULT = {
  score: 62,
  metrics: [
    {
      key: 'CREDIT_USE',
      value: 105.6,
      sentence:
        'Usas el 105,6 % del cupo de tus tarjetas: debes 4.539.024 con un cupo de 4.300.000.',
    },
  ],
};

const TRANSACTIONS_RESULT = {
  total: 2,
  truncated: false,
  rows: [
    {
      id: 'tx_1',
      date: '2026-10-01',
      amount: 4_000_000,
      type: 'LOAN_REPAYMENT',
      description: 'ABONO CARLOS PEREZ desde 310 555 0000',
    },
    {
      id: 'tx_2',
      date: '2026-10-02',
      amount: 150_000,
      type: 'TRANSFER',
      description: 'TRANSF ANA MARIA ROJAS PRIETO NEQUI 3001112233',
    },
  ],
};

const STATUS = {
  month: { from: '', spentUsd: 1, budgetUsd: 20, pct: 5 },
  day: { from: '', spentUsd: 0.1, budgetUsd: 3, pct: 3.3 },
  warning: false,
  blocked: false,
  monthResetsOn: '2026-12-01',
};

interface Stored {
  id: string;
  userId: string;
  messages: Anthropic.MessageParam[];
  turns: ChatTurn[];
  pseudonyms: Record<string, string>;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

function setup(
  script: FakeStep[] | AssistantLlmClient,
  toolOutputs: Record<string, unknown> = {},
) {
  const llm = Array.isArray(script) ? new FakeLlmClient(script) : script;
  let stored: Stored = {
    id: CONV_ID,
    userId: USER_ID,
    messages: [],
    turns: [],
    pseudonyms: {},
    expiresAt: new Date('2026-12-08T15:00:00Z'),
    createdAt: NOW,
    updatedAt: NOW,
  };
  const prisma = {
    assistantConversation: {
      findFirst: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(where.id === CONV_ID ? stored : null),
      ),
      update: jest.fn(({ data }: { data: Partial<Stored> }) => {
        stored = { ...stored, ...data };
        return Promise.resolve(stored);
      }),
    },
  };
  const tools = {
    definitions: READ_TOOLS,
    execute: jest.fn((name: string): Promise<ToolOutput> => {
      if (!(name in toolOutputs)) {
        return Promise.reject(new ToolInputError(`Unknown tool ${name}`));
      }
      return Promise.resolve({ result: toolOutputs[name], scope: { rows: 1 } });
    }),
  };
  const propose = {
    execute: jest.fn((conversationId: string, name: string, input: unknown) =>
      Promise.resolve({
        batchId: 'batch_1',
        result: { proposalId: 'prop_1', name, input, conversationId },
        scope: { proposals: 1 },
      }),
    ),
  };
  const memory = { active: jest.fn().mockResolvedValue([]) };
  const audit: AuditEntry[] = [];
  const auditService = {
    record: jest.fn((entry: AuditEntry) => {
      audit.push(entry);
      return Promise.resolve();
    }),
  };
  const budget = {
    assertCanCall: jest.fn().mockResolvedValue(undefined),
    status: jest.fn().mockResolvedValue(STATUS),
  };
  const config = {
    get: jest.fn().mockReturnValue({
      models: { chat: 'claude-opus-5-5' },
    }),
  };
  const service = new ChatService(
    prisma as unknown as PrismaService,
    {
      getUserId: jest.fn().mockResolvedValue(USER_ID),
    } as unknown as CurrentUserService,
    llm,
    tools as unknown as ReadToolsService,
    propose as unknown as ProposeToolsService,
    {
      pseudonymizerFor: (_userId: string, existing: Record<string, string>) =>
        Promise.resolve(new Pseudonymizer(RULES, existing)),
    } as unknown as PrivacyService,
    auditService as unknown as AuditService,
    budget as unknown as BudgetGuardService,
    config as unknown as ConfigService<AppConfig, true>,
    memory as unknown as MemoryService,
    { alwaysBlock: () => 'App rules (test)' } as unknown as KnowledgeService,
  );
  const requests = () =>
    llm instanceof FakeLlmClient ? llm.requests : ([] as LlmRequest[]);
  return {
    service,
    tools,
    propose,
    audit,
    budget,
    requests,
    stored: () => stored,
  };
}

const send = (service: ChatService, text: string) =>
  service.sendMessage(CONV_ID, text, { screen: 'inicio' }, NOW);

describe('ChatService — verificador de cifras', () => {
  it('rechaza una cifra inventada: reintenta una vez y, si sigue, la marca', async () => {
    const { service, audit, requests } = setup(
      [
        {
          content: [toolUseBlock('t1', 'get_health_score', { periodId: null })],
          stopReason: 'tool_use',
        },
        // 239.024 is a subtraction the model made: no tool returned it.
        {
          content: [textBlock('Debes 4.539.024 y tu sobrecupo es de 239.024.')],
          stopReason: 'end_turn',
        },
        {
          content: [textBlock('Tu sobrecupo es de 239.024.')],
          stopReason: 'end_turn',
        },
      ],
      { get_health_score: HEALTH_RESULT },
    );

    const reply = await send(service, '¿Cómo voy con las tarjetas?');

    expect(reply.reply).toEqual({
      text: 'Tu sobrecupo es de 239.024.',
      status: 'UNVERIFIED_FIGURES',
      unverifiedFigures: ['239.024'],
      toolsUsed: ['get_health_score'],
    });
    // One retry: the third call carries the verifier's note.
    expect(requests()).toHaveLength(3);
    const third = requests()[2]?.messages ?? [];
    const retry = third[third.length - 1];
    expect(JSON.stringify(retry)).toContain('[grounding-check]');
    expect(
      audit.filter((entry) => entry.action === 'GROUNDING_FAILED'),
    ).toHaveLength(2);
  });

  it('si el reintento cita solo cifras de las herramientas, la respuesta sale limpia', async () => {
    const { service } = setup(
      [
        {
          content: [toolUseBlock('t1', 'get_health_score', { periodId: null })],
          stopReason: 'tool_use',
        },
        {
          content: [textBlock('Tu sobrecupo es de 239.024.')],
          stopReason: 'end_turn',
        },
        {
          content: [
            textBlock(
              'Usas el 105,6 % del cupo: debes 4.539.024 con un cupo de 4.300.000.',
            ),
          ],
          stopReason: 'end_turn',
        },
      ],
      { get_health_score: HEALTH_RESULT },
    );

    const reply = await send(service, '¿Cómo voy con las tarjetas?');

    expect(reply.reply.status).toBe('OK');
    expect(reply.reply.unverifiedFigures).toEqual([]);
  });
});

describe('ChatService — seudonimización', () => {
  it('no sale ningún nombre ni teléfono hacia el modelo, y la web ve los reales', async () => {
    const { service, requests, stored } = setup(
      [
        {
          content: [
            toolUseBlock('t1', 'search_transactions', {
              from: '2026-10-01',
              to: '2026-10-31',
              accountId: null,
              type: null,
              category: null,
              text: null,
              minAmount: null,
            }),
          ],
          stopReason: 'tool_use',
        },
        {
          content: [
            textBlock('PERSONA_1 te abonó 4.000.000 y TITULAR movió 150.000.'),
          ],
          stopReason: 'end_turn',
        },
      ],
      { search_transactions: TRANSACTIONS_RESULT },
    );

    const reply = await send(
      service,
      'Soy Ana María Rojas, ¿Carlos Pérez me pagó? Mi Nequi es 300 111 2233',
    );

    const sent = JSON.stringify(requests());
    for (const leaked of [
      'Ana',
      'ANA',
      'ROJAS',
      'Carlos',
      'CARLOS',
      'PEREZ',
      'Pérez',
      '3001112233',
      '300 111 2233',
      '310 555 0000',
    ]) {
      expect(sent).not.toContain(leaked);
    }
    expect(sent).toContain('PERSONA_1');
    expect(sent).toContain('TEL_PROPIO_1');
    // What is stored for the conversation is pseudonymized too…
    expect(JSON.stringify(stored().messages)).not.toContain('CARLOS');
    expect(JSON.stringify(stored().turns)).not.toContain('Carlos');
    // …and the web gets the real names back (as first seen: in Derek's text).
    expect(reply.reply.text).toBe(
      'Carlos Pérez te abonó 4.000.000 y Ana María Rojas movió 150.000.',
    );
    expect(reply.reply.status).toBe('OK');
  });
});

describe('ChatService — bucle de herramientas', () => {
  it('cachea el system prompt y las herramientas, y pide esfuerzo bajo', async () => {
    const { service, requests } = setup([
      { content: [textBlock('Vas bien.')], stopReason: 'end_turn' },
    ]);

    await send(service, 'Hola');

    const [request] = requests();
    expect(request).toMatchObject({
      model: 'claude-opus-5-5',
      system: `${CHAT_SYSTEM_PROMPT}\n\nApp rules (test)`,
      effort: 'low',
      maxTokens: 8000,
    });
    expect(request?.tools.map((tool) => tool.name)).toEqual(
      CHAT_TOOLS.map((tool) => tool.name),
    );
    expect(request?.tools.map((tool) => tool.name)).toEqual(
      [...(request?.tools.map((tool) => tool.name) ?? [])].sort(),
    );
    expect(request?.tools.every((tool) => tool.strict === true)).toBe(true);
    // The date and screen go in the user turn, after the cached prefix.
    expect(JSON.stringify(request?.messages[0])).toContain(
      'today: 2026-11-08 (America/Bogota)',
    );
  });

  it(`se detiene a las ${MAX_TOOL_ROUNDS} rondas y deja el historial válido`, async () => {
    const { service, stored, audit } = setup(
      [
        (request) => ({
          content: [
            toolUseBlock(`t${request.messages.length}`, 'get_overview', {}),
          ],
          stopReason: 'tool_use',
        }),
      ],
      { get_overview: { accounts: [] } },
    );

    const reply = await send(service, '¿Cuánto tengo?');

    expect(reply.reply.status).toBe('TOOL_LIMIT');
    expect(audit.filter((e) => e.action === 'TOOL_READ')).toHaveLength(
      MAX_TOOL_ROUNDS,
    );
    expect(audit.filter((e) => e.action === 'MODEL_CALL')).toHaveLength(
      MAX_TOOL_ROUNDS + 1,
    );
    // Every tool_use has its tool_result, so the next turn is a valid request.
    const messages = stored().messages;
    const last = messages[messages.length - 1];
    expect(last?.role).toBe('user');
    expect(JSON.stringify(last)).toContain('tool_result');
  });

  it('un error de herramienta vuelve al modelo como is_error', async () => {
    const { service, requests, audit } = setup([
      {
        content: [toolUseBlock('t1', 'get_nothing', {})],
        stopReason: 'tool_use',
      },
      { content: [textBlock('No encontré eso.')], stopReason: 'end_turn' },
    ]);

    await send(service, 'Hola');

    const second = requests()[1]?.messages ?? [];
    const results = second[second.length - 1]
      ?.content as Anthropic.ToolResultBlockParam[];
    expect(results[0]).toMatchObject({
      tool_use_id: 't1',
      is_error: true,
      content: 'Unknown tool get_nothing',
    });
    expect(audit.find((e) => e.action === 'TOOL_ERROR')).toMatchObject({
      toolName: 'get_nothing',
      errorCode: 'INPUT',
    });
  });

  it('un rechazo del modelo se muestra sin romper la pantalla', async () => {
    const { service, audit } = setup([{ content: [], stopReason: 'refusal' }]);

    const reply = await send(service, 'Hola');

    expect(reply.reply).toMatchObject({
      status: 'REFUSED',
      text: 'No pude responder esto. Prueba a reformular la pregunta.',
    });
    expect(audit.some((e) => e.action === 'REFUSAL')).toBe(true);
  });

  it('guarda en la auditoría tokens, costo y request id, sin contenido', async () => {
    const { service, audit } = setup([
      {
        content: [textBlock('Vas bien.')],
        stopReason: 'end_turn',
        model: 'claude-opus-5-5',
        usage: {
          input_tokens: 1_000,
          output_tokens: 500,
          cache_read_input_tokens: 8_000,
          cache_creation_input_tokens: 0,
        },
      },
    ]);

    const reply = await send(service, 'Mi secreto: 3001112233');

    const call = audit.find((e) => e.action === 'MODEL_CALL');
    // 1.000 × 4 + 8.000 × 0,20 + 500 × 20 = 15.600 µ$.
    expect(call).toMatchObject({
      model: 'claude-opus-5-5',
      inputTokens: 1_000,
      outputTokens: 500,
      cacheReadTokens: 8_000,
      costMicroUsd: 15_600,
      requestId: 'req_fake_1',
      stopReason: 'end_turn',
    });
    expect(reply.usage.turnCostUsd).toBe(0.0156);
    expect(JSON.stringify(audit)).not.toContain('secreto');
    expect(JSON.stringify(audit)).not.toContain('3001112233');
  });
});

describe('ChatService — errores y topes', () => {
  it('sin API key responde 503 y no llama a nadie', async () => {
    class Off extends AssistantLlmClient {
      readonly available = false;
      create = jest.fn();
    }
    const off = new Off();
    const { service } = setup(off);

    await expect(send(service, 'Hola')).rejects.toThrow(
      ServiceUnavailableException,
    );
    expect(off.create).not.toHaveBeenCalled();
  });

  it('si la IA falla a mitad del turno, no se guarda nada del turno', async () => {
    class Failing extends AssistantLlmClient {
      readonly available = true;
      create = jest
        .fn()
        .mockRejectedValue(new LlmUnavailableError('down', 529, 'HTTP_529'));
    }
    const { service, stored, audit } = setup(new Failing());

    await expect(send(service, 'Hola')).rejects.toThrow(
      ServiceUnavailableException,
    );
    expect(stored().messages).toEqual([]);
    expect(audit.find((e) => e.action === 'MODEL_ERROR')).toMatchObject({
      errorCode: 'HTTP_529',
    });
  });

  it('con el tope alcanzado responde 429 antes de llamar al modelo', async () => {
    const { service, budget, requests } = setup([
      { content: [textBlock('Hola')], stopReason: 'end_turn' },
    ]);
    budget.assertCanCall.mockRejectedValue(
      new HttpException('tope', HttpStatus.TOO_MANY_REQUESTS),
    );

    await expect(send(service, 'Hola')).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
    });
    expect(requests()).toHaveLength(0);
  });

  it('404 para una conversación que no existe o venció', async () => {
    const { service } = setup([]);

    await expect(service.sendMessage('other', 'Hola', {}, NOW)).rejects.toThrow(
      NotFoundException,
    );
  });
});

describe('ChatService — propuestas', () => {
  it('el modelo propone, el chat guarda el lote y nada se aplica; el texto llega con los nombres reales', async () => {
    const { service, propose, requests } = setup([
      {
        content: [
          toolUseBlock('t1', 'propose_transfer', {
            fromAccountId: 'savings',
            toAccountId: 'visa',
            amount: 150_000,
            description: 'Pago a PERSONA_1',
            transactionDate: null,
            reason: 'Pidió pagar la tarjeta',
          }),
        ],
        stopReason: 'tool_use',
      },
      {
        content: [
          textBlock(
            'Propuse el pago de 150.000. Revísalo y aplícalo en el lote.',
          ),
        ],
        stopReason: 'end_turn',
      },
    ]);

    const reply = await send(
      service,
      'Paga 150.000 de la VISA, a Carlos Pérez',
    );

    // The tokens the model wrote are stored as the real values.
    expect(propose.execute).toHaveBeenCalledWith(
      CONV_ID,
      'propose_transfer',
      expect.objectContaining({ description: 'Pago a Carlos Pérez' }),
    );
    expect(reply.proposals).toEqual({ batchId: 'batch_1', created: 1 });
    expect(reply.reply.toolsUsed).toEqual(['propose_transfer']);
    // The model sees the proposal tools, and its prompt says it cannot apply.
    expect(requests()[0]?.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        'propose_create_transaction',
        'propose_transfer',
        'propose_update_transaction',
        'propose_delete_transaction',
        'search_transactions',
      ]),
    );
    expect(requests()[0]?.system).toMatch(/changes nothing/);
    expect(reply.reply.status).toBe('OK');
  });

  it('una propuesta inválida vuelve al modelo como error de herramienta', async () => {
    const { service, propose, requests } = setup([
      {
        content: [
          toolUseBlock('t1', 'propose_delete_transaction', {
            transactionId: 'x',
            reason: 'r',
          }),
        ],
        stopReason: 'tool_use',
      },
      { content: [textBlock('No pude proponerlo.')], stopReason: 'end_turn' },
    ]);
    propose.execute.mockRejectedValueOnce(
      new ToolInputError(
        'Loan movements are managed from /loans, not from here',
      ),
    );

    const reply = await send(service, 'Borra ese préstamo');

    const second = requests()[1]?.messages ?? [];
    const results = second[second.length - 1]
      ?.content as Anthropic.ToolResultBlockParam[];
    expect(results[0]).toMatchObject({
      is_error: true,
      content: 'Loan movements are managed from /loans, not from here',
    });
    expect(reply.proposals).toBeNull();
  });
});
