import { generateKeyPairSync } from 'node:crypto';
import type { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { ApiKeys } from '../../src/auth/api-keys.ts';
import { BearerAuthentication } from '../../src/auth/bearer-auth.ts';
import { JoseAccessTokens } from '../../src/auth/crypto.ts';
import { LinkManagement } from '../../src/management/service.ts';
import { loadConfig } from '../../src/platform/config.ts';
import { InProcessRequestLimiter } from '../../src/platform/request-limiter.ts';
import { MemoryApiKeyStore } from '../helpers/api-key-memory-store.ts';

it('real authenticated list route rejects year zero before DB and preserves generated microsecond cursors', async () => {
  const owner = '11111111-1111-4111-8111-111111111111';
  const id = '22222222-2222-4222-8222-222222222222';
  const now = new Date();
  const authStore = new MemoryApiKeyStore();
  authStore.users.add(owner);
  const apiKeys = new ApiKeys(authStore);
  const tokens = new JoseAccessTokens({
    ...generateKeyPairSync('rsa', { modulusLength: 2048 }),
    issuer: 'cursor-fixture',
    audience: 'cursor-api',
    kid: 'cursor-key',
  });
  const authentication = new BearerAuthentication({ apiKeys, accessTokens: tokens });
  const row = {
    id,
    slug: 'Abc1234',
    destination_url: 'https://example.invalid/',
    created_at: new Date('2026-01-01T00:00:00.123Z'),
    expires_at: null,
    disabled: false,
    cursor_time: '2026-01-01T00:00:00.123456Z',
  };
  const query = vi
    .fn()
    .mockResolvedValueOnce({ rows: [row, row] })
    .mockResolvedValueOnce({ rows: [] });
  const management = new LinkManagement(
    { query } as unknown as Pick<Pool, 'query'>,
    'https://short.example',
  );
  const app = buildApp({
    config: loadConfig({ DATABASE_URL: 'fixture-only', LOG_LEVEL: 'silent' }),
    bearerAuth: { authentication, apiKeys },
    management,
    requestLimiter: new InProcessRequestLimiter(),
  });
  try {
    const token = await tokens.issue(owner, now);
    const headers = { authorization: `Bearer ${token}` };
    const invalid = Buffer.from(
      JSON.stringify({ time: '0000-01-01T00:00:00.123456Z', id }),
    ).toString('base64url');
    const rejected = await app.inject({ url: `/v1/links?cursor=${invalid}`, headers });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().error.code).toBe('VALIDATION_ERROR');
    expect(query).not.toHaveBeenCalled();
    const first = await app.inject({ url: '/v1/links?pageSize=1', headers });
    expect(first.statusCode).toBe(200);
    const next = await app.inject({
      url: `/v1/links?pageSize=1&cursor=${first.json().nextCursor as string}`,
      headers,
    });
    expect(next.statusCode).toBe(200);
    expect(query.mock.lastCall?.[1]).toEqual([owner, row.cursor_time, id, 2]);
  } finally {
    await app.close();
  }
});
