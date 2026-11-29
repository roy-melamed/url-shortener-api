import { Pool, type PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { buildRuntimeApp } from '../../src/platform/http-runtime.ts';
import { runtimeFixtureEnvironment } from '../helpers/http-runtime-environment.ts';

describe('shared-runtime readiness failure and recovery', () => {
  it('sanitizes failed pool acquisition, leaves liveness independent, and recovers', async () => {
    const output = vi.spyOn(process.stdout, 'write');
    const release = vi.fn();
    const client = {
      query: vi.fn().mockResolvedValue({ rows: [{ '?column?': 1 }] }),
      release,
    } as unknown as PoolClient;
    let attempt = 0;
    const connect = vi.spyOn(Pool.prototype, 'connect').mockImplementation((async () => {
      if (attempt++ === 0) throw new Error('private-host private-credential private-sql');
      return client;
    }) as typeof Pool.prototype.connect);
    const { app } = buildRuntimeApp(runtimeFixtureEnvironment());
    try {
      expect((await app.inject({ url: '/healthz' })).statusCode).toBe(200);
      expect(connect).not.toHaveBeenCalled();
      const failure = await app.inject({ url: '/readyz' });
      expect(failure.statusCode).toBe(503);
      expect(failure.json().error).toMatchObject({
        code: 'INTERNAL',
        message: 'Service unavailable.',
      });
      expect(failure.body).not.toContain('private-');
      expect((await app.inject({ url: '/healthz' })).statusCode).toBe(200);
      const recovery = await app.inject({ url: '/readyz' });
      expect(recovery.statusCode).toBe(200);
      expect(recovery.json()).toEqual({ status: 'ok' });
      expect(release).toHaveBeenCalledWith(false);
      const logs = output.mock.calls.map(([chunk]) => String(chunk)).join('');
      expect(logs).toContain('request completed');
      expect(logs).not.toContain('private-host');
      expect(logs).not.toContain('private-credential');
      expect(logs).not.toContain('private-sql');
    } finally {
      await app.close();
      vi.restoreAllMocks();
    }
  });
});
