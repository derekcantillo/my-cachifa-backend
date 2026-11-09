import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConflictException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '@config/configuration';
import { toFinancialCalendarDate } from '@common/utils/period.util';
import { formatCalendarDate } from '@modules/accounts/lib/credit-card';

export const BACKUP_MISSING_MESSAGE =
  'Falta el respaldo de hoy: corre scripts/backup-now.sh (o espera al servicio de respaldo) y vuelve a intentarlo.';

export interface BackupRef {
  /** Bogotá day of the backup, `YYYY-MM-DD`. */
  day: string;
  /** `MARKER` = `scripts/backup-now.sh` (restore-tested); `SERVICE` = the `backup` service. */
  source: 'MARKER' | 'SERVICE';
  sha256: string | null;
}

/**
 * Today's backup, as the app container sees it (design B.6). Two read-only
 * mounts: a folder with the marker `scripts/backup-now.sh` writes after its
 * restore test (`last-verified.json`), and the status volume of the `backup`
 * service (`last_backup.json`). Either one with today's Bogotá day is enough.
 * The marker's `file` path is a host path the container cannot see, so it is
 * not checked: the day and the sha256 are.
 */
@Injectable()
export class BackupCheckService {
  constructor(private readonly config: ConfigService<AppConfig, true>) {}

  /** The backup of `now`'s day, or `null`. */
  find(now: Date = new Date()): BackupRef | null {
    const { backupMarkerDir, backupStatusDir } = this.config.get('assistant', {
      infer: true,
    });
    const today = formatCalendarDate(toFinancialCalendarDate(now));

    const marker = readJson(join(backupMarkerDir, 'last-verified.json'));
    if (
      marker &&
      marker['day'] === today &&
      typeof marker['sha256'] === 'string'
    ) {
      return { day: today, source: 'MARKER', sha256: marker['sha256'] };
    }

    const status = readJson(join(backupStatusDir, 'last_backup.json'));
    const last = status?.['lastSuccessAt'];
    if (typeof last === 'string') {
      const when = new Date(last);
      if (
        !Number.isNaN(when.getTime()) &&
        formatCalendarDate(toFinancialCalendarDate(when)) === today
      ) {
        return { day: today, source: 'SERVICE', sha256: null };
      }
    }
    return null;
  }

  /** 409 with the command to run if there is no backup from today. */
  assertToday(now: Date = new Date()): BackupRef {
    const found = this.find(now);
    if (!found) throw new ConflictException(BACKUP_MISSING_MESSAGE);
    return found;
  }
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    if (!existsSync(path)) return null;
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    // A broken file counts as no backup.
    return null;
  }
}
