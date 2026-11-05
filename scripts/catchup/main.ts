import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ApiClient } from './api';
import { checkTodayBackup } from './backup';
import { CreatedLogWriter, defaultLogPath, readLog, writeLog } from './log';
import { parseMovementsFile, runMovements } from './movements';
import { parsePlansFile, runPlans } from './plans';
import { ask, closePrompt, readSecret } from './prompt';
import { runRollback } from './rollback';
import { bogotaDayKey } from './util';

const USAGE = `Usage (dry-run unless --apply):
  pnpm catchup movements --file <import.json> --account-id <id> --visa-id <id> [--apply] [--log <created.json>]
  pnpm catchup plans --file <plans.json> --card-id <id> [--apply] [--log <created.json>]
  pnpm catchup rollback --log <created.json> [--apply]

Environment:
  CATCHUP_API_URL      default http://127.0.0.1:3000/api/v1
  CATCHUP_API_KEY      if unset, asked without echo
  CATCHUP_BACKUP_DIR   default ~/cachifa-backups (today's backup, required by --apply)`;

function parseArgs(argv: string[]): {
  command: string;
  flags: Map<string, string | true>;
} {
  const [command = '', ...rest] = argv;
  const flags = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(arg.slice(2), next);
      i++;
    } else {
      flags.set(arg.slice(2), true);
    }
  }
  return { command, flags };
}

function required(flags: Map<string, string | true>, name: string): string {
  const value = flags.get(name);
  if (typeof value !== 'string')
    throw new Error(`--${name} is required\n\n${USAGE}`);
  return value;
}

const readJson = (path: string): unknown =>
  JSON.parse(readFileSync(path, 'utf8'));

async function main(): Promise<number> {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (!['movements', 'plans', 'rollback'].includes(command)) {
    console.log(USAGE);
    return command ? 2 : 0;
  }
  const apply = flags.get('apply') === true;
  const todayKey = bogotaDayKey();
  const out = (line: string) => console.log(line);

  // Validate the input files before asking for anything.
  const file =
    command === 'rollback' ? undefined : resolve(required(flags, 'file'));
  const content = file ? readJson(file) : undefined;
  const logPath =
    typeof flags.get('log') === 'string'
      ? resolve(flags.get('log') as string)
      : file
        ? defaultLogPath(file, todayKey)
        : resolve(required(flags, 'log'));

  const apiKey = process.env.CATCHUP_API_KEY || (await readSecret('API key: '));
  const api = new ApiClient({
    baseUrl: process.env.CATCHUP_API_URL || 'http://127.0.0.1:3000/api/v1',
    apiKey,
    minIntervalMs: process.env.CATCHUP_MIN_INTERVAL_MS
      ? Number(process.env.CATCHUP_MIN_INTERVAL_MS)
      : undefined,
  });
  const backupDir =
    process.env.CATCHUP_BACKUP_DIR || join(homedir(), 'cachifa-backups');
  const common = {
    api,
    out,
    ask,
    checkBackup: () => checkTodayBackup(backupDir, todayKey),
    log: () => new CreatedLogWriter(logPath, file ?? ''),
  };
  out(
    `API: ${process.env.CATCHUP_API_URL || 'http://127.0.0.1:3000/api/v1'} · ${apply ? 'APLICAR' : 'prueba (dry-run)'}\n`,
  );

  switch (command) {
    case 'movements':
      return runMovements(
        {
          file: parseMovementsFile(content),
          accountId: required(flags, 'account-id'),
          visaId: required(flags, 'visa-id'),
          apply,
        },
        common,
      );
    case 'plans':
      return runPlans(
        {
          file: parsePlansFile(content),
          cardId: required(flags, 'card-id'),
          apply,
        },
        { ...common, todayKey },
      );
    default: {
      const log = readLog(logPath);
      if (log.entries.length === 0)
        throw new Error(`${logPath} has no entries`);
      return runRollback(
        { log, apply },
        { api, out, ask, save: (next) => writeLog(logPath, next) },
      );
    }
  }
}

main()
  .then((code) => {
    closePrompt();
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    closePrompt();
    console.error(
      `✗ ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  });
