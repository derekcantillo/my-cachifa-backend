import { ApiClient, ApiError } from './api';
import { checkTodayBackup } from './backup';
import { runRollback } from './rollback';
import type { CreatedLog } from './log';

describe('ApiClient', () => {
  const response = (
    status: number,
    body: unknown = {},
    headers: Record<string, string> = {},
  ) =>
    new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers,
    });

  it('spaces requests to stay under the rate limit and sends the key only as a header', async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const fetchImpl = jest.fn(() => Promise.resolve(response(200, [])));
    const api = new ApiClient({
      baseUrl: 'http://api/api/v1/',
      apiKey: 'secret',
      minIntervalMs: 1500,
      fetchImpl,
      now: () => clock,
      sleep: (ms) => {
        sleeps.push(ms);
        clock += ms;
        return Promise.resolve();
      },
    });

    await api.get('/accounts');
    await api.get('/accounts');

    expect(sleeps).toEqual([1500]);
    expect(fetchImpl).toHaveBeenCalledWith('http://api/api/v1/accounts', {
      method: 'GET',
      headers: { 'X-API-Key': 'secret' },
      body: undefined,
    });
  });

  it('retries a 429 after Retry-After', async () => {
    const sleeps: number[] = [];
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(response(429, {}, { 'retry-after': '7' }))
      .mockResolvedValueOnce(response(201, { id: 'tx' }));
    const api = new ApiClient({
      baseUrl: 'http://api',
      apiKey: 'k',
      minIntervalMs: 0,
      fetchImpl,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    });

    await expect(api.post('/transactions', { amount: 1 })).resolves.toEqual({
      id: 'tx',
    });
    expect(sleeps).toContain(7000);
  });

  it('errors carry the status and the API message, never the key', async () => {
    const api = new ApiClient({
      baseUrl: 'http://api',
      apiKey: 'secret-key',
      minIntervalMs: 0,
      fetchImpl: jest
        .fn()
        .mockResolvedValue(
          response(400, { message: ['amount must be positive'] }),
        ),
    });

    const error = await api
      .post('/transactions', {})
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 400 });
    expect(String((error as Error).message)).toMatch(/amount must be positive/);
    expect(String((error as Error).message)).not.toMatch(/secret-key/);
  });
});

describe('checkTodayBackup', () => {
  const fs = (files: Record<string, string>) => ({
    exists: (path: string) => path === '/b' || path in files,
    read: (path: string) => files[path],
    list: () => Object.keys(files).map((path) => path.replace('/b/', '')),
  });

  it('prefers the verified marker of today', () => {
    expect(
      checkTodayBackup(
        '/b',
        '2026-11-05',
        fs({
          '/b/last-verified.json': JSON.stringify({
            day: '2026-11-05',
            file: '/b/cachifa-20261105-0900.sql.gz',
          }),
          '/b/cachifa-20261105-0900.sql.gz': '',
        }),
      ),
    ).toEqual({
      ok: true,
      verified: true,
      file: '/b/cachifa-20261105-0900.sql.gz',
    });
  });

  it('accepts an unverified dump of today, never one from yesterday', () => {
    expect(
      checkTodayBackup(
        '/b',
        '2026-11-05',
        fs({ '/b/cachifa-20261105-1018.sql.gz': '' }),
      ),
    ).toMatchObject({ ok: true, verified: false });
    expect(
      checkTodayBackup(
        '/b',
        '2026-11-05',
        fs({
          '/b/cachifa-20261104-1718.sql.gz': '',
          '/b/last-verified.json': JSON.stringify({
            day: '2026-11-04',
            file: '/b/cachifa-20261104-1718.sql.gz',
          }),
        }),
      ),
    ).toMatchObject({ ok: false });
  });
});

describe('runRollback', () => {
  const log = (): CreatedLog => ({
    source: '/import/x.json',
    entries: [
      { kind: 'plan', id: 'plan_1', createdAt: '' },
      { kind: 'transaction', id: 'tx_1', createdAt: '' },
      {
        kind: 'transaction',
        id: 'tx_2',
        createdAt: '',
        rolledBackAt: 'earlier',
      },
      { kind: 'transaction', id: 'tx_3', createdAt: '' },
    ],
  });

  it('deletes newest first, skips what was rolled back and treats 404 as gone', async () => {
    const deleted: string[] = [];
    const api = {
      delete: jest.fn((path: string) => {
        deleted.push(path);
        return path.includes('tx_1')
          ? Promise.reject(new ApiError(404, {}, 'DELETE', path))
          : Promise.resolve();
      }),
    };
    const saved: CreatedLog[] = [];
    const current = log();

    const code = await runRollback(
      { log: current, apply: true },
      {
        api,
        out: () => undefined,
        ask: jest.fn().mockResolvedValue('borrar'),
        save: (next) => saved.push(structuredClone(next)),
      },
    );

    expect(code).toBe(0);
    expect(deleted).toEqual([
      '/transactions/tx_3',
      '/transactions/tx_1',
      '/installment-plans/plan_1',
    ]);
    expect(current.entries.every((entry) => entry.rolledBackAt)).toBe(true);
    expect(saved).toHaveLength(3);
  });

  it('dry-run deletes nothing; a wrong confirmation either', async () => {
    const api = { delete: jest.fn() };
    const deps = { api, out: () => undefined, save: () => undefined };

    await runRollback(
      { log: log(), apply: false },
      { ...deps, ask: jest.fn() },
    );
    await runRollback(
      { log: log(), apply: true },
      { ...deps, ask: jest.fn().mockResolvedValue('si') },
    );

    expect(api.delete).not.toHaveBeenCalled();
  });
});
