import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** One thing the tool created through the API, so `rollback` can delete it. */
export interface CreatedEntry {
  kind: 'transaction' | 'plan';
  id: string;
  /** `id` of the row in the import file. */
  sourceId?: string;
  date?: string;
  amount?: string;
  description?: string;
  /** Kept here because the API has no notes field for them. */
  bankDescription?: string;
  reference?: string;
  createdAt: string;
  rolledBackAt?: string;
}

export interface CreatedLog {
  source: string;
  entries: CreatedEntry[];
}

/** `created-<YYYY-MM-DD>.json` next to the import file. */
export function defaultLogPath(importFile: string, todayKey: string): string {
  return join(dirname(importFile), `created-${todayKey}.json`);
}

export function readLog(path: string): CreatedLog {
  if (!existsSync(path)) return { source: '', entries: [] };
  return JSON.parse(readFileSync(path, 'utf8')) as CreatedLog;
}

/** Atomic write (temp + rename), mode 600: it names real movements. */
export function writeLog(path: string, log: CreatedLog): void {
  const temp = `${path}.tmp`;
  writeFileSync(temp, `${JSON.stringify(log, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

/** Appends right after each creation, so a crash still leaves the ids. */
export class CreatedLogWriter {
  private readonly log: CreatedLog;

  constructor(
    readonly path: string,
    source: string,
    private readonly write: (path: string, log: CreatedLog) => void = writeLog,
    read: (path: string) => CreatedLog = readLog,
  ) {
    this.log = read(path);
    this.log.source ||= source;
  }

  add(entry: Omit<CreatedEntry, 'createdAt'>): void {
    this.log.entries.push({ ...entry, createdAt: new Date().toISOString() });
    this.write(this.path, this.log);
  }

  get entries(): readonly CreatedEntry[] {
    return this.log.entries;
  }
}
