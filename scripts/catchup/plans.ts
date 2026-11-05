import { Prisma } from '@prisma/client';
import {
  parseCalendarDate,
  statementOnOrAfter,
} from '@modules/accounts/lib/credit-card';
import {
  describePlan,
  type CardCycle,
} from '@modules/installment-plans/lib/installment-schedule';
import type { ApiClient } from './api';
import type { BackupCheck } from './backup';
import type { CreatedLogWriter } from './log';
import { formatMoney, toCents } from './util';

/** Same calendar as the backend (`installment-schedule.ts`), so the check can't drift from it. */

export interface ImportPlan {
  kind: 'PURCHASE' | 'REFINANCE' | 'LEGACY';
  description: string;
  category: string | null;
  principal: number;
  installmentCount: number;
  monthlyRate: number;
  startDate: string;
  firstStatementDate?: string;
  billedBeforeTracking?: number;
  recognizeInstallments?: boolean;
  /** From the statement: "va en la k/N" and what's left to bill. */
  bankCurrentInstallment: number;
  bankRemainingBalance: number;
}

export interface PlansFile {
  card?: string;
  /** The statement the bank figures come from. */
  anchorCutDate: string;
  plans: ImportPlan[];
}

/** One peso: the bank rounds its own way (celular: 4.374.374 vs 4.374.375). */
export const TOLERANCE_CENTS = 100;

export function parsePlansFile(raw: unknown): PlansFile {
  const file = raw as PlansFile;
  const problems: string[] = [];
  if (!parseCalendarDate(file?.anchorCutDate ?? '')) {
    problems.push('anchorCutDate must be YYYY-MM-DD');
  }
  if (!Array.isArray(file?.plans)) problems.push('plans must be a list');
  for (const [index, plan] of (file?.plans ?? []).entries()) {
    const where = `plans[${index}] (${plan?.description ?? 'no description'})`;
    if (!['PURCHASE', 'REFINANCE', 'LEGACY'].includes(plan?.kind))
      problems.push(`${where}: invalid kind`);
    if (!(plan?.principal > 0))
      problems.push(`${where}: principal must be > 0`);
    if (!Number.isInteger(plan?.installmentCount))
      problems.push(`${where}: installmentCount must be an integer`);
    if (!parseCalendarDate(plan?.startDate ?? ''))
      problems.push(`${where}: startDate must be YYYY-MM-DD`);
    if (
      plan?.firstStatementDate &&
      !parseCalendarDate(plan.firstStatementDate)
    ) {
      problems.push(`${where}: firstStatementDate must be YYYY-MM-DD`);
    }
    if (!Number.isInteger(plan?.bankCurrentInstallment))
      problems.push(`${where}: bankCurrentInstallment is required`);
    if (typeof plan?.bankRemainingBalance !== 'number')
      problems.push(`${where}: bankRemainingBalance is required`);
  }
  if (problems.length > 0)
    throw new Error(`Invalid plans file:\n- ${problems.join('\n- ')}`);
  return file;
}

export interface PlanCheck {
  plan: ImportPlan;
  installmentAmount: number;
  currentInstallment: number;
  remainingPrincipal: number;
  /** `remainingPrincipal − bankRemainingBalance`, in cents. */
  differenceCents: number;
  ok: boolean;
  problem: string | null;
}

/**
 * The plan's calendar seen from the statement's cut date: how many installments
 * the bank has billed by then and what's left must match the statement.
 */
export function checkPlan(
  plan: ImportPlan,
  cycle: CardCycle,
  anchorCutDate: string,
): PlanCheck {
  // Like the backend: the given month at the card's cut day, or the first cut from the purchase.
  const firstStatement = plan.firstStatementDate
    ? parseCalendarDate(plan.firstStatementDate)!
    : statementOnOrAfter(
        cycle.statementDay,
        parseCalendarDate(plan.startDate)!,
      );
  const view = describePlan(
    {
      principal: new Prisma.Decimal(plan.principal),
      installmentCount: plan.installmentCount,
      monthlyRate: new Prisma.Decimal(plan.monthlyRate),
      firstStatementDate: firstStatement,
    },
    cycle,
    {
      status: 'ACTIVE',
      billedBeforeTracking: plan.billedBeforeTracking ?? 0,
      recognizeInstallments:
        plan.recognizeInstallments ?? plan.kind !== 'REFINANCE',
      settlementInstallment: null,
    },
    [],
    parseCalendarDate(anchorCutDate)!,
  );
  const remaining = view.remainingPrincipal.toNumber();
  const differenceCents =
    toCents(remaining) - toCents(plan.bankRemainingBalance);
  const problems: string[] = [];
  if (view.currentInstallment !== plan.bankCurrentInstallment) {
    problems.push(
      `va en la ${view.currentInstallment}/${plan.installmentCount} y el banco dice ${plan.bankCurrentInstallment}`,
    );
  }
  if (Math.abs(differenceCents) > TOLERANCE_CENTS) {
    problems.push(
      `saldo ${formatMoney(toCents(remaining))} y el banco dice ${formatMoney(toCents(plan.bankRemainingBalance))}`,
    );
  }
  return {
    plan,
    installmentAmount: view.installmentAmount.toNumber(),
    currentInstallment: view.currentInstallment,
    remainingPrincipal: remaining,
    differenceCents,
    ok: problems.length === 0,
    problem: problems.length > 0 ? problems.join('; ') : null,
  };
}

interface ExistingPlan {
  id: string;
  description: string;
  principal: number;
  startDate: string;
}

/** Same description, principal and start date = the same plan (it isn't created twice). */
export function findExisting(
  plan: ImportPlan,
  existing: readonly ExistingPlan[],
): ExistingPlan | undefined {
  return existing.find(
    (item) =>
      item.description === plan.description &&
      toCents(item.principal) === toCents(plan.principal) &&
      item.startDate === plan.startDate,
  );
}

export function toCreatePlanBody(plan: ImportPlan, cardId: string) {
  return {
    accountId: cardId,
    kind: plan.kind,
    description: plan.description,
    ...(plan.category ? { category: plan.category } : {}),
    principal: plan.principal,
    installmentCount: plan.installmentCount,
    monthlyRate: plan.monthlyRate,
    startDate: plan.startDate,
    ...(plan.firstStatementDate
      ? { firstStatementDate: plan.firstStatementDate }
      : {}),
    billedBeforeTracking: plan.billedBeforeTracking ?? 0,
    ...(plan.recognizeInstallments === undefined
      ? {}
      : { recognizeInstallments: plan.recognizeInstallments }),
  };
}

interface CardResponse {
  id: string;
  name: string;
  type: string;
  creditCard: {
    statementDay: number | null;
    paymentDueDay: number | null;
    nextStatementDate: string | null;
    remainingInstallmentPrincipal?: number;
    activePlans?: number;
  } | null;
}

interface PendingResponse {
  description: string;
  number: number;
  installmentCount: number;
  dueDate: string;
  principal: number;
  accountName: string;
}

export interface PlansDeps {
  api: Pick<ApiClient, 'get' | 'post'>;
  out: (line: string) => void;
  ask: (question: string) => Promise<string | null>;
  checkBackup: () => BackupCheck;
  log: () => CreatedLogWriter;
  todayKey: string;
}

export const CONFIRM_WORD = 'aplicar';

/** `catchup plans`: dry-run by default; never applies if any plan disagrees with the statement. */
export async function runPlans(
  options: { file: PlansFile; cardId: string; apply: boolean },
  deps: PlansDeps,
): Promise<number> {
  const { api, out } = deps;
  const { file, cardId } = options;
  const accounts = await api.get<CardResponse[]>('/accounts');
  const card = accounts.find((item) => item.id === cardId);
  if (!card || card.type !== 'CREDIT_CARD' || !card.creditCard) {
    out(`✗ ${cardId} no es una tarjeta de crédito.`);
    return 1;
  }
  const { statementDay, paymentDueDay } = card.creditCard;
  if (statementDay === null || paymentDueDay === null) {
    out(
      `✗ ${card.name} no tiene día de corte o de pago: configúralos primero (PATCH /accounts/${cardId}).`,
    );
    return 1;
  }
  const cycle = { statementDay, paymentDueDay };

  const existing = await api.get<ExistingPlan[]>(
    `/installment-plans?accountId=${encodeURIComponent(cardId)}`,
  );
  const checks = file.plans.map((plan) =>
    checkPlan(plan, cycle, file.anchorCutDate),
  );
  out(
    `${card.name}: ${file.plans.length} planes, vistos al corte del ${file.anchorCutDate}.`,
  );
  for (const check of checks) {
    const duplicate = findExisting(check.plan, existing);
    out(
      `  ${check.ok ? '✓' : '✗'} ${check.plan.description}: cuota ${formatMoney(toCents(check.installmentAmount))}, ` +
        `va en la ${check.currentInstallment}/${check.plan.installmentCount}, queda ${formatMoney(toCents(check.remainingPrincipal))}` +
        ` (banco ${formatMoney(toCents(check.plan.bankRemainingBalance))})` +
        (duplicate ? `  — ya existe: ${duplicate.id}` : '') +
        (check.problem ? `\n      ${check.problem}` : ''),
    );
  }
  const expectedCents = file.plans.reduce(
    (sum, plan) => sum + toCents(plan.bankRemainingBalance),
    0,
  );
  out(`Capital por facturar según el extracto: ${formatMoney(expectedCents)}.`);
  const others = existing.filter(
    (item) => !file.plans.some((plan) => findExisting(plan, [item])),
  );
  if (others.length > 0) {
    out(
      `  (la tarjeta ya tiene ${others.length} plan(es) que no están en el archivo: su capital también suma en la tarjeta)`,
    );
  }

  const failing = checks.filter((check) => !check.ok);
  if (failing.length > 0) {
    out(
      `\n✗ ${failing.length} plan(es) no cuadran con el extracto: no se aplica nada.`,
    );
    return 2;
  }
  const toCreate = checks.filter(
    (check) => !findExisting(check.plan, existing),
  );
  if (!options.apply) {
    out(
      `\nPrueba (dry-run): se crearían ${toCreate.length} planes. Agrega --apply para crearlos.`,
    );
    return 0;
  }
  if (toCreate.length === 0) {
    out('\nTodos los planes ya existen: nada que crear.');
  } else {
    const backup = deps.checkBackup();
    if (!backup.ok) {
      out(`\n✗ ${backup.reason}`);
      return 1;
    }
    out(
      `\nRespaldo de hoy: ${backup.file}${backup.verified ? ' (verificado)' : ' (SIN verificar)'}`,
    );
    const answer = await deps.ask(
      `Se crearán ${toCreate.length} planes en ${card.name}. Escribe "${CONFIRM_WORD}" para seguir: `,
    );
    if ((answer ?? '').trim() !== CONFIRM_WORD) {
      out('Cancelado: no se escribió nada.');
      return 1;
    }
    const log = deps.log();
    for (const check of toCreate) {
      const created = await api.post<{ id: string }>(
        '/installment-plans',
        toCreatePlanBody(check.plan, cardId),
      );
      log.add({
        kind: 'plan',
        id: created.id,
        description: check.plan.description,
        date: check.plan.startDate,
        amount: String(check.plan.principal),
      });
      out(`  ✓ ${check.plan.description} → ${created.id}`);
    }
    out(`Ids creados: ${log.path}`);
  }

  const after = (await api.get<CardResponse[]>('/accounts')).find(
    (item) => item.id === cardId,
  );
  const remaining = after?.creditCard?.remainingInstallmentPrincipal;
  if (remaining === undefined) {
    out(
      '✗ La API no devuelve remainingInstallmentPrincipal: ¿falta desplegar el paso 5?',
    );
    return 1;
  }
  const difference = toCents(remaining) - expectedCents;
  out(
    `\nremainingInstallmentPrincipal de ${card.name}: ${formatMoney(toCents(remaining))} ` +
      `(esperado ${formatMoney(expectedCents)}${Math.abs(difference) <= TOLERANCE_CENTS ? ' ✓' : `, diferencia ${formatMoney(difference)} ✗`})`,
  );
  const nextCut = after?.creditCard?.nextStatementDate;
  if (
    nextCut &&
    file.anchorCutDate < deps.todayKey &&
    nextCut <= deps.todayKey
  ) {
    out(
      '  (ojo: ya pasó otro corte desde el extracto, así que el backend ya facturó otra cuota)',
    );
  }
  const pending = await api.get<PendingResponse[]>(
    '/installment-plans/pending',
  );
  out(`Cuotas pendientes del período (${pending.length}):`);
  for (const item of pending) {
    out(
      `  ${item.dueDate}  ${item.description} ${item.number}/${item.installmentCount}  ${formatMoney(toCents(item.principal))}  (${item.accountName})`,
    );
  }
  return Math.abs(difference) <= TOLERANCE_CENTS ? 0 : 3;
}
