import { Category, TransactionType } from '@prisma/client';
import { CreateTransactionDto } from '@modules/expenses/dto/create-transaction.dto';
import { sortForApply } from './apply-order';
import {
  balanceEffects,
  changeEffects,
  type AnchorMap,
  type MovementShape,
} from './balance-effect';
import { ProposalInvalidError, validateBody } from './dto-validation';
import { CHAT_SCOPE, scopeViolation } from './scope';

const ANCHOR = new Date('2026-11-01T05:00:00Z');
const anchors: AnchorMap = new Map([
  ['savings', ANCHOR],
  ['card', ANCHOR],
  ['cash', null],
]);
const move = (overrides: Partial<MovementShape> = {}): MovementShape => ({
  type: TransactionType.EXPENSE,
  amount: 100_000.5,
  accountId: 'savings',
  toAccountId: null,
  transactionDate: new Date('2026-11-05T17:00:00Z'),
  ...overrides,
});

describe('balanceEffects', () => {
  it.each([
    [TransactionType.EXPENSE, { savings: -10_000_050 }],
    [TransactionType.SAVING, { savings: -10_000_050 }],
    [TransactionType.DEBT_PAYMENT, { savings: -10_000_050 }],
    [TransactionType.INCOME, { savings: 10_000_050 }],
    [TransactionType.LOAN_REPAYMENT, { savings: 10_000_050 }],
  ])('%s', (type, expected) => {
    expect(balanceEffects(move({ type }), anchors)).toEqual(expected);
  });

  it('una transferencia (pago de tarjeta) resta en el origen y suma en el destino', () => {
    expect(
      balanceEffects(
        move({ type: TransactionType.TRANSFER, toAccountId: 'card' }),
        anchors,
      ),
    ).toEqual({ savings: -10_000_050, card: 10_000_050 });
  });

  it('lo anterior al ancla de una cuenta no la mueve (cada lado con su ancla)', () => {
    const early = new Date('2026-10-20T17:00:00Z');
    expect(balanceEffects(move({ transactionDate: early }), anchors)).toEqual(
      {},
    );
    expect(
      balanceEffects(
        move({
          type: TransactionType.TRANSFER,
          accountId: 'cash',
          toAccountId: 'card',
          transactionDate: early,
        }),
        anchors,
      ),
    ).toEqual({ cash: -10_000_050 });
  });

  it('un movimiento sin cuenta no mueve ningún saldo', () => {
    expect(balanceEffects(move({ accountId: null }), anchors)).toEqual({});
  });
});

describe('changeEffects', () => {
  it('crear, editar y borrar', () => {
    const a = move({ amount: 100 });
    const b = move({ amount: 150 });
    expect(changeEffects(null, a, anchors)).toEqual({ savings: -10_000 });
    expect(changeEffects(a, b, anchors)).toEqual({ savings: -5_000 });
    expect(changeEffects(a, null, anchors)).toEqual({ savings: 10_000 });
    expect(changeEffects(a, a, anchors)).toEqual({});
  });

  it('mover un gasto de cuenta', () => {
    expect(
      changeEffects(
        move({ amount: 10 }),
        move({ amount: 10, accountId: 'cash' }),
        anchors,
      ),
    ).toEqual({ savings: 1_000, cash: -1_000 });
  });
});

describe('scopeViolation', () => {
  it('un lote de chat deja pasar los cuatro tipos en cualquier cuenta y fecha', () => {
    expect(
      scopeViolation(CHAT_SCOPE, 'CREATE_TRANSFER', ['a', 'b'], ['2026-01-01']),
    ).toBeNull();
  });

  it('respeta tipos, cuentas y rango del lote', () => {
    const scope = {
      allowedKinds: ['CREATE_TRANSACTION'],
      accountIds: ['savings'],
      from: '2026-10-01',
      to: '2026-10-31',
    };
    expect(
      scopeViolation(scope, 'CREATE_TRANSACTION', ['savings'], ['2026-10-05']),
    ).toBeNull();
    expect(
      scopeViolation(scope, 'DELETE_TRANSACTION', ['savings'], []),
    ).toMatch(/does not allow/);
    expect(
      scopeViolation(scope, 'CREATE_TRANSACTION', ['cash'], ['2026-10-05']),
    ).toMatch(/other accounts/);
    // A transfer with Savings as one side is inside.
    expect(
      scopeViolation(
        scope,
        'CREATE_TRANSACTION',
        ['cash', 'savings'],
        ['2026-10-05'],
      ),
    ).toBeNull();
    expect(
      scopeViolation(scope, 'CREATE_TRANSACTION', ['savings'], ['2026-11-01']),
    ).toMatch(/outside/);
  });
});

describe('sortForApply', () => {
  it('el salario primero, luego por fecha y por creación', () => {
    const p = (
      seq: number,
      kind: string,
      payload: object,
      before: object | null = null,
    ) => ({
      seq,
      kind,
      payload,
      before,
    });
    const sorted = sortForApply([
      p(1, 'CREATE_TRANSACTION', {
        type: 'EXPENSE',
        transactionDate: '2026-11-03T17:00:00Z',
      }),
      p(2, 'CREATE_TRANSACTION', {
        type: 'INCOME',
        category: 'SALARY',
        transactionDate: '2026-11-28T17:00:00Z',
      }),
      p(
        3,
        'UPDATE_TRANSACTION',
        {},
        { transactionDate: '2026-11-01T17:00:00Z' },
      ),
      p(4, 'CREATE_TRANSACTION', {
        type: 'EXPENSE',
        transactionDate: '2026-11-03T17:00:00Z',
      }),
    ]);
    expect(sorted.map((x) => x.seq)).toEqual([2, 3, 1, 4]);
  });
});

describe('validateBody', () => {
  it('usa el mismo DTO que la API', () => {
    const dto = validateBody(CreateTransactionDto, {
      type: 'EXPENSE',
      amount: 38_000,
      category: Category.FOOD,
    });
    expect(dto.amount).toBe(38_000);
  });

  it.each([
    [
      { type: 'FINANCED_PURCHASE', amount: 1, category: 'FOOD' },
      /installment/i,
    ],
    [{ type: 'LOAN_GIVEN', amount: 1, category: 'LOAN' }, /loan/i],
    [{ type: 'EXPENSE', amount: -5, category: 'FOOD' }, /positive/],
    [
      { type: 'EXPENSE', amount: 5, category: 'FOOD', extra: 1 },
      /should not exist/,
    ],
  ])('rechaza %o', (body, message) => {
    expect(() => validateBody(CreateTransactionDto, body)).toThrow(
      ProposalInvalidError,
    );
    expect(() => validateBody(CreateTransactionDto, body)).toThrow(message);
  });
});
