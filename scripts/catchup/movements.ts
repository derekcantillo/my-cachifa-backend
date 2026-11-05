import { ApiError, type ApiClient } from './api';
import type { BackupCheck } from './backup';
import type { CreatedLogWriter } from './log';
import {
  addDays,
  bogotaDayKey,
  bogotaNoon,
  chunk,
  daysBetween,
  formatMoney,
  fromCents,
  toCents,
} from './util';

// ─── Import file ──────────────────────────────────────────────────────────────

export interface ImportMovement {
  id: string;
  date: string;
  amount: string;
  bankDescription?: string;
  reference?: string;
  type: string;
  category: string | null;
  description: string;
  hold?: boolean;
  holdReason?: string | null;
  from?: string | null;
  to?: string | null;
}

export interface MovementsFile {
  meta: {
    account?: string;
    anchor: { date: string; balance: number };
    expectedBalance3Nov?: number;
  };
  movements: ImportMovement[];
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const IMPORTABLE_TYPES = ['EXPENSE', 'INCOME', 'TRANSFER'];
/** Same limit as the backend DTO. */
const DESCRIPTION_MAX = 255;

/** Validates the file before anything is read from or sent to the API. */
export function parseMovementsFile(raw: unknown): MovementsFile {
  const file = raw as MovementsFile;
  const problems: string[] = [];
  const anchor = file?.meta?.anchor;
  if (!anchor || !DAY.test(anchor.date) || typeof anchor.balance !== 'number') {
    problems.push('meta.anchor needs date (YYYY-MM-DD) and balance (number)');
  }
  if (!Array.isArray(file?.movements))
    problems.push('movements must be a list');
  const ids = new Set<string>();
  for (const [index, row] of (file?.movements ?? []).entries()) {
    const where = `movements[${index}] (${row?.id ?? 'no id'})`;
    if (!row?.id) problems.push(`${where}: missing id`);
    else if (ids.has(row.id)) problems.push(`${where}: repeated id`);
    else ids.add(row.id);
    if (!DAY.test(row?.date ?? ''))
      problems.push(`${where}: date must be YYYY-MM-DD`);
    try {
      if (toCents(row.amount) <= 0)
        problems.push(`${where}: amount must be > 0`);
    } catch {
      problems.push(`${where}: invalid amount ${String(row?.amount)}`);
    }
    if (row?.hold) continue;
    if (!IMPORTABLE_TYPES.includes(row?.type)) {
      problems.push(
        `${where}: type ${row?.type} is not EXPENSE, INCOME or TRANSFER`,
      );
    }
    if (row?.type !== 'TRANSFER' && !row?.category) {
      problems.push(`${where}: category is required`);
    }
    if ((row?.description ?? '').length > DESCRIPTION_MAX) {
      problems.push(`${where}: description longer than ${DESCRIPTION_MAX}`);
    }
  }
  if (problems.length > 0) {
    throw new Error(`Invalid import file:\n- ${problems.join('\n- ')}`);
  }
  return file;
}

// ─── Mapping to the API ───────────────────────────────────────────────────────

export type Direction = 'in' | 'out';

export interface CreateTransactionBody {
  amount: number;
  type: 'EXPENSE' | 'INCOME' | 'TRANSFER';
  category?: string;
  description: string;
  accountId: string;
  toAccountId?: string;
  transactionDate: string;
}

export interface PlannedMovement {
  source: ImportMovement;
  /** For the account being caught up. */
  direction: Direction;
  cents: number;
  /** Signed effect on the account's balance. */
  signedCents: number;
  body: CreateTransactionBody;
}

export interface MappingOptions {
  accountId: string;
  visaId: string;
  /** `to` of the rows that are payments to the card. */
  visaName?: string;
}

export const VISA_NAME = 'TC VISA Bancolombia';

/**
 * A row as the app records it: amount and type as they come, the category of
 * the file (a TRANSFER has none: the backend stores OTHER), the short
 * description, and the day at noon Bogotá (the web's convention for a picked
 * day). The bank description and reference have no field in the API: they
 * stay in the created log, next to the id.
 */
export function toPlannedMovement(
  row: ImportMovement,
  options: MappingOptions,
): PlannedMovement {
  const cents = toCents(row.amount);
  const base = {
    amount: fromCents(cents),
    description: row.description.trim(),
    accountId: options.accountId,
    transactionDate: bogotaNoon(row.date),
  };
  if (row.type === 'TRANSFER') {
    if ((row.to ?? '') !== (options.visaName ?? VISA_NAME)) {
      throw new Error(
        `Row ${row.id}: only transfers to "${options.visaName ?? VISA_NAME}" are imported (to = "${row.to}"); mark it hold`,
      );
    }
    return {
      source: row,
      direction: 'out',
      cents,
      signedCents: -cents,
      body: { ...base, type: 'TRANSFER', toAccountId: options.visaId },
    };
  }
  const direction: Direction = row.type === 'INCOME' ? 'in' : 'out';
  return {
    source: row,
    direction,
    cents,
    signedCents: direction === 'in' ? cents : -cents,
    body: {
      ...base,
      type: row.type as 'EXPENSE' | 'INCOME',
      category: row.category ?? undefined,
    },
  };
}

export const isSalary = (planned: PlannedMovement) =>
  planned.body.type === 'INCOME' && planned.body.category === 'SALARY';

// ─── Matching against what the API already has ────────────────────────────────

export interface ExistingTransaction {
  id: string;
  type: string;
  amount: number;
  transactionDate: string;
  accountId: string | null;
  toAccountId: string | null;
}

const INCREASING = ['INCOME', 'LOAN_REPAYMENT'];
const DECREASING = [
  'EXPENSE',
  'SAVING',
  'DEBT_PAYMENT',
  'LOAN_GIVEN',
  'TRANSFER',
  'FINANCED_PURCHASE',
];

/** How an existing transaction moves the account's balance (same rules as the backend). */
export function directionOf(
  tx: ExistingTransaction,
  accountId: string,
): Direction | null {
  if (tx.type === 'TRANSFER' && tx.toAccountId === accountId) return 'in';
  if (tx.accountId !== accountId) return null;
  if (INCREASING.includes(tx.type)) return 'in';
  if (DECREASING.includes(tx.type)) return 'out';
  return null;
}

export interface MatchResult {
  fresh: PlannedMovement[];
  existing: { planned: PlannedMovement; transaction: ExistingTransaction }[];
  ambiguous: { planned: PlannedMovement; candidates: ExistingTransaction[] }[];
}

/**
 * 1 to 1: same direction, same amount, date within ±1 day (Bogotá). Each row
 * takes the closest free candidate; candidates on the same day are
 * interchangeable (two identical charges), so only two equally close
 * candidates on different days make a row ambiguous. Rows go in date order,
 * so re-running after an import pairs every row with what it created.
 */
export function matchMovements(
  planned: readonly PlannedMovement[],
  existing: readonly ExistingTransaction[],
  accountId: string,
): MatchResult {
  const free = existing
    .map((transaction) => ({
      transaction,
      direction: directionOf(transaction, accountId),
      cents: toCents(transaction.amount),
      day: bogotaDayKey(transaction.transactionDate),
    }))
    .filter((item) => item.direction !== null)
    .sort(
      (a, b) =>
        a.day.localeCompare(b.day) ||
        a.transaction.id.localeCompare(b.transaction.id),
    );
  const taken = new Set<string>();
  const result: MatchResult = { fresh: [], existing: [], ambiguous: [] };

  const ordered = [...planned].sort(
    (a, b) =>
      a.source.date.localeCompare(b.source.date) ||
      a.source.id.localeCompare(b.source.id),
  );
  for (const row of ordered) {
    const candidates = free
      .filter(
        (item) =>
          !taken.has(item.transaction.id) &&
          item.direction === row.direction &&
          item.cents === row.cents &&
          Math.abs(daysBetween(row.source.date, item.day)) <= 1,
      )
      .map((item) => ({
        ...item,
        distance: Math.abs(daysBetween(row.source.date, item.day)),
      }));
    if (candidates.length === 0) {
      result.fresh.push(row);
      continue;
    }
    const best = Math.min(...candidates.map((item) => item.distance));
    const closest = candidates.filter((item) => item.distance === best);
    if (new Set(closest.map((item) => item.day)).size > 1) {
      result.ambiguous.push({
        planned: row,
        candidates: closest.map((item) => item.transaction),
      });
      continue;
    }
    taken.add(closest[0].transaction.id);
    result.existing.push({ planned: row, transaction: closest[0].transaction });
  }
  return result;
}

// ─── Lots and expected balances ───────────────────────────────────────────────

export interface Lot {
  number: number;
  rows: PlannedMovement[];
}

export const LOT_SIZE = 25;

/** The salary first (it opens a period), then the rest by date, 25 per lot. */
export function buildLots(
  fresh: readonly PlannedMovement[],
  size = LOT_SIZE,
): Lot[] {
  const byDate = (a: PlannedMovement, b: PlannedMovement) =>
    a.source.date.localeCompare(b.source.date) ||
    a.source.id.localeCompare(b.source.id);
  const salary = fresh.filter(isSalary).sort(byDate);
  const rest = fresh.filter((row) => !isSalary(row)).sort(byDate);
  const lots = [...(salary.length > 0 ? [salary] : []), ...chunk(rest, size)];
  return lots.map((rows, index) => ({ number: index + 1, rows }));
}

/**
 * The anchor holds the balance at the end of `anchorDate`: rows on that day or
 * before are already inside it and must not move it; later rows add up.
 */
export function expectedAfterLot(
  previousCents: number,
  lot: Lot,
  anchorDate: string,
): number {
  return lot.rows
    .filter((row) => row.source.date > anchorDate)
    .reduce((balance, row) => balance + row.signedCents, previousCents);
}

// ─── Run ──────────────────────────────────────────────────────────────────────

interface AccountResponse {
  id: string;
  name: string;
  type: string;
  currentBalance: number;
  initialBalance: number;
  initialBalanceDate: string | null;
}

interface AdjustmentResponse {
  id: string;
  reason: string;
  newAmount: number;
  newDate: string | null;
  statementDate: string | null;
  revertedById: string | null;
}

interface PeriodResponse {
  id: string;
  label: string;
  startDate: string;
  endDate: string | null;
}

interface LedgerResponse {
  income: number;
  expenses: number;
  openingBalance: number;
  closingBalance: number;
}

export interface MovementsDeps {
  api: Pick<ApiClient, 'get' | 'post'>;
  out: (line: string) => void;
  /** Written confirmation; resolves to what the user typed. */
  ask: (question: string) => Promise<string | null>;
  checkBackup: () => BackupCheck;
  log: () => CreatedLogWriter;
}

export interface MovementsOptions extends MappingOptions {
  file: MovementsFile;
  apply: boolean;
}

export const CONFIRM_WORD = 'aplicar';

async function balanceOf(
  api: MovementsDeps['api'],
  accountId: string,
): Promise<AccountResponse> {
  const accounts = await api.get<AccountResponse[]>('/accounts');
  const account = accounts.find((item) => item.id === accountId);
  if (!account) throw new Error(`Account ${accountId} not found`);
  return account;
}

/** Transactions of every period that overlaps `[from, to]` (Bogotá days). */
async function transactionsBetween(
  api: MovementsDeps['api'],
  from: string,
  to: string,
): Promise<{ periods: PeriodResponse[]; transactions: ExistingTransaction[] }> {
  const periods = await api.get<PeriodResponse[]>('/financial-periods');
  const overlapping = periods.filter(
    (period) =>
      bogotaDayKey(period.startDate) <= to &&
      (period.endDate === null ||
        bogotaDayKey(new Date(Date.parse(period.endDate) - 1)) >= from),
  );
  const transactions: ExistingTransaction[] = [];
  for (const period of overlapping) {
    const rows = await api.get<ExistingTransaction[]>(
      `/transactions?periodId=${encodeURIComponent(period.id)}`,
    );
    transactions.push(
      ...rows.filter((tx) => {
        const day = bogotaDayKey(tx.transactionDate);
        return day >= from && day <= to;
      }),
    );
  }
  return { periods: overlapping, transactions };
}

/**
 * `catchup movements`: dry-run by default. With `apply`, creates the new rows
 * in lots and checks the account balance after each one; stops at the first
 * lot that doesn't add up. Returns the process exit code.
 */
export async function runMovements(
  options: MovementsOptions,
  deps: MovementsDeps,
): Promise<number> {
  const { file, accountId } = options;
  const { out, api } = deps;
  const anchor = file.meta.anchor;
  const anchorCents = toCents(anchor.balance);

  const held = file.movements.filter((row) => row.hold);
  const planned = file.movements
    .filter((row) => !row.hold)
    .map((row) => toPlannedMovement(row, options));
  out(
    `Archivo: ${file.movements.length} filas, ${planned.length} a importar, ${held.length} retenidas (hold).`,
  );
  for (const row of held) {
    out(
      `  retenida  ${row.date}  ${formatMoney(toCents(row.amount))}  ${row.description}  — ${row.holdReason ?? ''}`,
    );
  }

  // Precondition: the account is anchored to the file's anchor, and that anchor is current.
  const account = await balanceOf(api, accountId);
  const history = await api.get<AdjustmentResponse[]>(
    `/accounts/${encodeURIComponent(accountId)}/balance-adjustments`,
  );
  const current = history[0];
  const anchored =
    current !== undefined &&
    current.reason === 'STATEMENT' &&
    current.revertedById === null &&
    current.statementDate === anchor.date &&
    toCents(current.newAmount) === anchorCents &&
    toCents(account.initialBalance) === anchorCents &&
    account.initialBalanceDate === current.newDate;
  if (!anchored) {
    out(
      `✗ ${account.name} no está anclada al ${anchor.date} con ${formatMoney(anchorCents)}.` +
        `\n  Primero: POST /accounts/${accountId}/statement-balance {"date":"${anchor.date}","balance":${anchor.balance}}` +
        `\n  (ver docs/runbook-credit-cards.md, "Carga atrasada").`,
    );
    return 1;
  }
  out(
    `Cuenta: ${account.name}, anclada al ${anchor.date} con ${formatMoney(anchorCents)}; saldo hoy ${formatMoney(toCents(account.currentBalance))}.`,
  );

  const dates = planned.map((row) => row.source.date).sort();
  if (dates.length === 0) {
    out('Nada que importar.');
    return 0;
  }
  const from = addDays(dates[0], -1);
  const to = addDays(dates[dates.length - 1], 1);
  const { transactions } = await transactionsBetween(api, from, to);
  const match = matchMovements(planned, transactions, accountId);

  const ofAccount = transactions.filter(
    (tx) => directionOf(tx, accountId) !== null,
  );
  out(
    `\nEmparejado contra ${ofAccount.length} transacciones de la cuenta entre ${from} y ${to}:`,
  );
  out(
    `  nuevas: ${match.fresh.length} · ya existentes: ${match.existing.length} · ambiguas: ${match.ambiguous.length}`,
  );
  for (const { planned: row, transaction } of match.existing) {
    out(
      `  ya existe  ${row.source.date}  ${formatMoney(row.cents)}  ${row.source.description}  → ${transaction.id}`,
    );
  }
  for (const { planned: row, candidates } of match.ambiguous) {
    out(
      `  ambigua    ${row.source.date}  ${formatMoney(row.cents)}  ${row.source.description}  → ${candidates.map((item) => item.id).join(', ')}`,
    );
  }

  const lots = buildLots(match.fresh);
  let expected = toCents(account.currentBalance);
  out(`\nLotes (${lots.length}):`);
  for (const lot of lots) {
    expected = expectedAfterLot(expected, lot, anchor.date);
    const first = lot.rows[0].source.date;
    const last = lot.rows[lot.rows.length - 1].source.date;
    out(
      `  lote ${lot.number}: ${lot.rows.length} filas, ${first} a ${last}${lot.rows.some(isSalary) ? ' (salario)' : ''} → saldo esperado ${formatMoney(expected)}`,
    );
  }
  if (file.meta.expectedBalance3Nov !== undefined) {
    const target = toCents(file.meta.expectedBalance3Nov);
    out(
      `Saldo final esperado ${formatMoney(expected)} vs meta.expectedBalance3Nov ${formatMoney(target)}${expected === target ? ' ✓' : ` ✗ (diferencia ${formatMoney(expected - target)})`}`,
    );
  }

  if (!options.apply) {
    out(
      '\nPrueba (dry-run): no se escribió nada. Agrega --apply para crear las nuevas.',
    );
    return match.ambiguous.length > 0 ? 2 : 0;
  }
  if (match.ambiguous.length > 0) {
    out(
      '\n✗ Hay filas ambiguas: resuélvelas (márcalas hold o corrige la fecha) antes de aplicar.',
    );
    return 2;
  }
  if (match.fresh.length === 0) {
    out('\nTodo ya existe: nada que crear.');
    return 0;
  }
  const backup = deps.checkBackup();
  if (!backup.ok) {
    out(`\n✗ ${backup.reason}`);
    return 1;
  }
  out(
    `\nRespaldo de hoy: ${backup.file}${backup.verified ? ' (verificado)' : ' (SIN verificar: no hay marca de backup-now.sh)'}`,
  );
  const answer = await deps.ask(
    `Se crearán ${match.fresh.length} transacciones en ${account.name}. Escribe "${CONFIRM_WORD}" para seguir: `,
  );
  if ((answer ?? '').trim() !== CONFIRM_WORD) {
    out('Cancelado: no se escribió nada.');
    return 1;
  }

  const log = deps.log();
  let before = toCents((await balanceOf(api, accountId)).currentBalance);
  for (const lot of lots) {
    for (const row of lot.rows) {
      const created = await api.post<{ id: string }>('/transactions', row.body);
      log.add({
        kind: 'transaction',
        id: created.id,
        sourceId: row.source.id,
        date: row.source.date,
        amount: row.source.amount,
        description: row.body.description,
        bankDescription: row.source.bankDescription,
        reference: row.source.reference,
      });
    }
    const wanted = expectedAfterLot(before, lot, anchor.date);
    const actual = toCents((await balanceOf(api, accountId)).currentBalance);
    if (actual !== wanted) {
      out(
        `✗ Lote ${lot.number}: el saldo quedó en ${formatMoney(actual)} y debía quedar en ${formatMoney(wanted)}. Me detengo.`,
      );
      out(
        `  Lo creado hasta aquí está en ${log.path} (catchup rollback lo deshace).`,
      );
      return 3;
    }
    out(
      `  ✓ lote ${lot.number}: ${lot.rows.length} creadas, saldo ${formatMoney(actual)}`,
    );
    before = actual;
  }

  out(`\nSaldo final ${formatMoney(before)}`);
  if (file.meta.expectedBalance3Nov !== undefined) {
    const target = toCents(file.meta.expectedBalance3Nov);
    out(
      `  vs meta.expectedBalance3Nov ${formatMoney(target)}${before === target ? ' ✓' : ` ✗ (diferencia ${formatMoney(before - target)})`}`,
    );
  }
  await printPeriodTotals(api, from, to, out);
  out(`Ids creados: ${log.path}`);
  return 0;
}

async function printPeriodTotals(
  api: MovementsDeps['api'],
  from: string,
  to: string,
  out: (line: string) => void,
): Promise<void> {
  const { periods } = await transactionsBetween(api, from, to);
  out('Totales por período (ledger):');
  for (const period of periods) {
    try {
      const ledger = await api.get<LedgerResponse>(
        `/period-ledger?periodId=${encodeURIComponent(period.id)}`,
      );
      out(
        `  ${period.label}: ingresos ${formatMoney(toCents(ledger.income))} · gastos ${formatMoney(toCents(ledger.expenses))} · cierre ${formatMoney(toCents(ledger.closingBalance))}`,
      );
    } catch (error) {
      out(
        `  ${period.label}: sin ledger (${error instanceof ApiError ? error.status : 'error'})`,
      );
    }
  }
}
