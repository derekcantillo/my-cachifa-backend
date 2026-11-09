import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConflictException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { AppConfig } from '@config/configuration';
import { BackupCheckService } from './backup-check.service';

// 8 Nov 2026, 22:00 Bogotá (9 Nov in UTC).
const NOW = new Date('2026-11-09T03:00:00Z');
let markerDir: string;
let statusDir: string;

function service() {
  return new BackupCheckService({
    get: () => ({ backupMarkerDir: markerDir, backupStatusDir: statusDir }),
  } as unknown as ConfigService<AppConfig, true>);
}
const marker = (body: object | string) =>
  writeFileSync(
    join(markerDir, 'last-verified.json'),
    typeof body === 'string' ? body : JSON.stringify(body),
  );
const status = (body: object) =>
  writeFileSync(join(statusDir, 'last_backup.json'), JSON.stringify(body));

beforeEach(() => {
  markerDir = mkdtempSync(join(tmpdir(), 'marker-'));
  statusDir = mkdtempSync(join(tmpdir(), 'status-'));
});
afterEach(() => {
  rmSync(markerDir, { recursive: true, force: true });
  rmSync(statusDir, { recursive: true, force: true });
});

describe('BackupCheckService', () => {
  it('acepta la marca de backup-now.sh de hoy, aunque su archivo no se vea desde el contenedor', () => {
    marker({
      file: '/Users/x/cachifa-backups/a.sql.gz',
      sha256: 'abc',
      day: '2026-11-08',
    });

    expect(service().find(NOW)).toEqual({
      day: '2026-11-08',
      source: 'MARKER',
      sha256: 'abc',
    });
  });

  it('acepta el último éxito del servicio de respaldo si cae hoy en Bogotá', () => {
    // 21:00 Bogotá on the 8th is already the 9th in UTC.
    status({ result: 'ok', lastSuccessAt: '2026-11-09T02:00:00Z' });

    expect(service().find(NOW)).toEqual({
      day: '2026-11-08',
      source: 'SERVICE',
      sha256: null,
    });
  });

  it.each([
    ['marca de ayer', () => marker({ sha256: 'abc', day: '2026-11-07' })],
    ['marca sin sha256', () => marker({ day: '2026-11-08' })],
    ['marca rota', () => marker('{no json')],
    [
      'servicio: éxito de ayer',
      () => status({ lastSuccessAt: '2026-11-08T04:00:00Z' }),
    ],
    ['servicio: nunca', () => status({ result: 'error', lastSuccessAt: null })],
    ['nada', () => undefined],
  ])('rechaza: %s', (_name, arrange) => {
    arrange();

    expect(service().find(NOW)).toBeNull();
    expect(() => service().assertToday(NOW)).toThrow(ConflictException);
    expect(() => service().assertToday(NOW)).toThrow('scripts/backup-now.sh');
  });
});
