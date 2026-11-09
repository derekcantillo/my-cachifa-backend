import { HttpStatus } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { AppConfig } from '@config/configuration';
import type { AuditEntry, AuditService } from '../audit/audit.service';
import { BudgetGuardService } from './budget-guard.service';

const USER_ID = 'user_1';
// 8 Nov 2026, 22:00 in Bogotá (already 9 Nov in UTC).
const NOW = new Date('2026-11-09T03:00:00Z');

function setup(monthMicro: number, dayMicro: number) {
  const recorded: AuditEntry[] = [];
  const audit = {
    costSince: jest.fn((_userId: string, from: Date) =>
      Promise.resolve(
        from.getTime() === new Date('2026-11-01T05:00:00Z').getTime()
          ? monthMicro
          : dayMicro,
      ),
    ),
    record: jest.fn((entry: AuditEntry) => {
      recorded.push(entry);
      return Promise.resolve();
    }),
  };
  const config = {
    get: jest.fn().mockReturnValue({ monthlyBudgetUsd: 20, dailyBudgetUsd: 3 }),
  };
  const guard = new BudgetGuardService(
    audit as unknown as AuditService,
    config as unknown as ConfigService<AppConfig, true>,
  );
  return { guard, audit, recorded };
}

describe('BudgetGuardService', () => {
  it('cuenta el mes y el día de Bogotá', async () => {
    const { guard, audit } = setup(4_200_000, 300_000);

    const status = await guard.status(USER_ID, NOW);

    expect(audit.costSince).toHaveBeenCalledWith(
      USER_ID,
      new Date('2026-11-01T05:00:00Z'),
    );
    expect(audit.costSince).toHaveBeenCalledWith(
      USER_ID,
      new Date('2026-11-08T05:00:00Z'),
    );
    expect(status).toMatchObject({
      month: { spentUsd: 4.2, budgetUsd: 20, pct: 21 },
      day: { spentUsd: 0.3, budgetUsd: 3, pct: 10 },
      warning: false,
      blocked: false,
      monthResetsOn: '2026-12-01',
    });
  });

  it.each([
    [16_000_000, 0, true],
    [15_900_000, 0, false],
    [0, 2_400_000, true],
  ])(
    'aviso al 80 %%: mes %d µ$, día %d µ$ → %s',
    async (month, day, warning) => {
      const { guard } = setup(month, day);

      expect((await guard.status(USER_ID, NOW)).warning).toBe(warning);
    },
  );

  it('deja pasar una llamada que cabe en los dos topes', async () => {
    const { guard } = setup(19_000_000, 2_000_000);

    await expect(
      guard.assertCanCall(USER_ID, 'claude-opus-5-5', 8_000, 'conv', NOW),
    ).resolves.toBeUndefined();
  });

  it('bloquea con 429 si la llamada podría pasar el tope del mes', async () => {
    // 19,90 spent + 0,16 reserve (8.000 tokens × 20 US$/M) > 20.
    const { guard, recorded } = setup(19_900_000, 0);

    await expect(
      guard.assertCanCall(USER_ID, 'claude-opus-5-5', 8_000, 'conv', NOW),
    ).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
      message:
        'Llegaste al tope de gasto del asistente de este mes (20 US$). Se reinicia el 1/12/2026.',
    });
    expect(recorded[0]).toMatchObject({
      action: 'BUDGET_BLOCKED',
      errorCode: 'MONTHLY_CAP',
    });
  });

  it('bloquea con 429 si la llamada podría pasar el tope del día', async () => {
    const { guard, recorded } = setup(5_000_000, 2_900_000);

    await expect(
      guard.assertCanCall(USER_ID, 'claude-opus-5-5', 8_000, null, NOW),
    ).rejects.toMatchObject({ status: HttpStatus.TOO_MANY_REQUESTS });
    expect(recorded[0]).toMatchObject({ errorCode: 'DAILY_CAP' });
  });
});
