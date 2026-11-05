import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type BackupCheck =
  | { ok: true; verified: boolean; file: string }
  | { ok: false; reason: string };

interface Marker {
  file?: unknown;
  day?: unknown;
}

const DUMP_NAME = /^cachifa-(\d{8})-\d{4}\.sql\.gz$/;

/**
 * Today's backup (`todayKey` = YYYY-MM-DD in Bogotá): the marker that
 * scripts/backup-now.sh leaves after a passed restore test, or at least a dump
 * from today in the folder (not verified).
 */
export function checkTodayBackup(
  dir: string,
  todayKey: string,
  fs: {
    exists: (path: string) => boolean;
    read: (path: string) => string;
    list: (path: string) => string[];
  } = {
    exists: existsSync,
    read: (path) => readFileSync(path, 'utf8'),
    list: (path) => readdirSync(path),
  },
): BackupCheck {
  if (!fs.exists(dir)) {
    return {
      ok: false,
      reason: `${dir} does not exist: run scripts/backup-now.sh`,
    };
  }
  const markerPath = join(dir, 'last-verified.json');
  if (fs.exists(markerPath)) {
    try {
      const marker = JSON.parse(fs.read(markerPath)) as Marker;
      if (
        marker.day === todayKey &&
        typeof marker.file === 'string' &&
        fs.exists(marker.file)
      ) {
        return { ok: true, verified: true, file: marker.file };
      }
    } catch {
      // A broken marker counts as none.
    }
  }
  const compact = todayKey.replace(/-/g, '');
  const todays = fs
    .list(dir)
    .filter((name) => DUMP_NAME.exec(name)?.[1] === compact)
    .sort();
  if (todays.length > 0) {
    return {
      ok: true,
      verified: false,
      file: join(dir, todays[todays.length - 1]),
    };
  }
  return {
    ok: false,
    reason: `No backup from ${todayKey} in ${dir}: run scripts/backup-now.sh first`,
  };
}
