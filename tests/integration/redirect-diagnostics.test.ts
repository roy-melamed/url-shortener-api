import { expect, it } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { loadConfig } from '../../src/platform/config.ts';
import { createLogger } from '../../src/platform/logger.ts';
import { RedirectService, type RedirectRow } from '../../src/redirect/service.ts';

it('records trusted redirect/cache decisions once and counts them without private request data', async () => {
  const lines: string[] = [];
  const config = loadConfig({ DATABASE_URL: 'fixture-only', LOG_LEVEL: 'silent' });
  const logger = createLogger(config, {
    destination: {
      write(chunk: string) {
        lines.push(chunk);
      },
    },
  });
  const row: RedirectRow = {
    id: '11111111-1111-4111-8111-111111111111',
    revision: '1',
    expires_at: null,
    disabled: false,
    destination: 'https://destination.example.invalid/path?secret=private',
  };
  const service = new RedirectService({
    store: {
      lookup: async (slug, cached) =>
        slug === 'Unavailable'
          ? Promise.reject(new Error('private database detail'))
          : slug === 'Absent'
            ? null
            : {
                ...row,
                disabled: slug === 'Disabled',
                expires_at: slug === 'Expired' ? new Date(0) : null,
                destination: cached ? null : row.destination,
              },
    },
  });
  const app = buildApp({ config, logger, redirect: service });
  try {
    const cases = [
      { path: 'Active', method: 'GET' as const, status: 302, result: 'active', cache: 'miss' },
      { path: 'Active', method: 'HEAD' as const, status: 302, result: 'active', cache: 'hit' },
      { path: 'Absent', method: 'GET' as const, status: 404, result: 'unknown', cache: 'miss' },
      { path: 'Absent', method: 'GET' as const, status: 404, result: 'unknown', cache: 'hit' },
      { path: 'Disabled', method: 'GET' as const, status: 404, result: 'unknown', cache: 'miss' },
      { path: 'Expired', method: 'GET' as const, status: 410, result: 'expired', cache: 'miss' },
      {
        path: 'Unavailable',
        method: 'GET' as const,
        status: 503,
        result: 'unavailable',
        cache: 'miss',
      },
    ];
    for (const [index, item] of cases.entries()) {
      const response = await app.inject({
        method: item.method,
        url: `/${item.path}?request-secret=private`,
        remoteAddress: '192.0.2.123',
        headers: {
          'x-request-id': `diagnostic-${index}`,
          referer: 'https://www.example.invalid/path?ref-secret=private',
        },
      });
      expect(response.statusCode).toBe(item.status);
      const records = lines
        .map((line) => JSON.parse(line))
        .filter((line) => line.requestId === `diagnostic-${index}`);
      expect(records).toHaveLength(1);
      expect(records[0].outcome).toMatchObject({ redirect: item.result, cache: item.cache });
    }
    expect(service.metrics.name).toBe('redirect.requests');
    expect(service.metrics.snapshot()).toEqual([
      { result: 'active', cache: 'hit', count: 1 },
      { result: 'active', cache: 'miss', count: 1 },
      { result: 'expired', cache: 'miss', count: 1 },
      { result: 'unknown', cache: 'hit', count: 1 },
      { result: 'unknown', cache: 'miss', count: 2 },
      { result: 'unavailable', cache: 'miss', count: 1 },
    ]);
    expect(lines.join('')).not.toContain('192.0.2.123');
    expect(lines.join('')).not.toContain('private');
    expect(lines.join('')).not.toContain('destination.example.invalid');
  } finally {
    await app.close();
  }
});
