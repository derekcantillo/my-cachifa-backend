import { ApiError, type ApiClient } from './api';
import type { CreatedLog } from './log';

export interface RollbackDeps {
  api: Pick<ApiClient, 'delete'>;
  out: (line: string) => void;
  ask: (question: string) => Promise<string | null>;
  save: (log: CreatedLog) => void;
}

export const CONFIRM_WORD = 'borrar';

const PATHS = {
  transaction: (id: string) => `/transactions/${encodeURIComponent(id)}`,
  plan: (id: string) => `/installment-plans/${encodeURIComponent(id)}`,
};

/**
 * `catchup rollback`: deletes through the API what a created log lists, newest
 * first, marking each entry as rolled back (a 404 counts as already gone).
 * Dry-run unless `apply`.
 */
export async function runRollback(
  options: { log: CreatedLog; apply: boolean },
  deps: RollbackDeps,
): Promise<number> {
  const { log } = options;
  const { out } = deps;
  const pending = log.entries.filter((entry) => !entry.rolledBackAt).reverse();
  out(
    `${pending.length} por borrar (${log.entries.length - pending.length} ya deshechas), de la más nueva a la más vieja:`,
  );
  for (const entry of pending) {
    out(
      `  ${entry.kind === 'plan' ? 'plan        ' : 'transacción '} ${entry.id}  ${entry.date ?? ''}  ${entry.amount ?? ''}  ${entry.description ?? ''}`,
    );
  }
  if (!options.apply) {
    out('\nPrueba (dry-run): no se borró nada. Agrega --apply para borrarlas.');
    return 0;
  }
  if (pending.length === 0) return 0;
  const answer = await deps.ask(
    `Se borrarán ${pending.length} registros. Escribe "${CONFIRM_WORD}" para seguir: `,
  );
  if ((answer ?? '').trim() !== CONFIRM_WORD) {
    out('Cancelado: no se borró nada.');
    return 1;
  }
  for (const entry of pending) {
    try {
      await deps.api.delete(PATHS[entry.kind](entry.id));
      out(`  ✓ borrado ${entry.id}`);
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404) {
        out(
          `✗ No se pudo borrar ${entry.id}: ${error instanceof Error ? error.message : String(error)}. Me detengo.`,
        );
        return 1;
      }
      out(`  · ${entry.id} ya no existía`);
    }
    entry.rolledBackAt = new Date().toISOString();
    deps.save(log);
  }
  return 0;
}
