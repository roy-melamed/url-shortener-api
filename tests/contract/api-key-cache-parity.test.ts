import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { buildRuntimeApp } from '../../src/platform/http-runtime.ts';
import { runtimeFixtureEnvironment } from '../helpers/http-runtime-environment.ts';
import { generateRuntimeOpenApi } from './offline-generator.ts';
import { buildApp } from '../../src/app.ts';
import { ApiKeys } from '../../src/auth/api-keys.ts';
import { BearerAuthentication } from '../../src/auth/bearer-auth.ts';
import { loadConfig } from '../../src/platform/config.ts';
import { MemoryApiKeyStore } from '../helpers/api-key-memory-store.ts';

type ResponseDoc = { headers?: Record<string, unknown>; content?: Record<string, unknown> };
type Document = {
  paths: Record<string, Record<string, { responses: Record<string, ResponseDoc> }>>;
};

describe('API-key cache-policy response parity', () => {
  it('matches the actual shared runtime for all anonymous methods and every documented status', async () => {
    const generated = (await generateRuntimeOpenApi(
      process.env.OPENAPI_TEST_PRAGMA_DRIFT === '1'
        ? (route) => {
            if (!route.url.startsWith('/v1/auth/api-keys')) return;
            const output = (
              route.schema as unknown as {
                'x-output': Record<string, { headers: Record<string, unknown> }>;
              }
            )['x-output'];
            for (const response of Object.values(output)) delete response.headers.Pragma;
          }
        : undefined,
    )) as unknown as Document;
    const snapshot = JSON.parse(await readFile('tests/contract/openapi.json', 'utf8')) as Document;
    const { app } = buildRuntimeApp(runtimeFixtureEnvironment());
    const cases = [
      { method: 'GET', url: '/v1/auth/api-keys', path: '/v1/auth/api-keys' },
      { method: 'HEAD', url: '/v1/auth/api-keys', path: '/v1/auth/api-keys' },
      {
        method: 'POST',
        url: '/v1/auth/api-keys',
        path: '/v1/auth/api-keys',
        payload: { name: 'fixture' },
      },
      {
        method: 'DELETE',
        url: '/v1/auth/api-keys/11111111-1111-4111-8111-111111111111',
        path: '/v1/auth/api-keys/{id}',
      },
    ] as const;
    try {
      for (const sample of cases) {
        const response = await app.inject({
          method: sample.method,
          url: sample.url,
          ...('payload' in sample ? { payload: sample.payload } : {}),
        });
        expect(response.statusCode).toBe(401);
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.headers.pragma).toBe('no-cache');
        for (const document of [generated, snapshot]) {
          const responses = document.paths[sample.path]![sample.method.toLowerCase()]!.responses;
          for (const contract of Object.values(responses)) {
            expect(contract.headers, `${sample.method} ${sample.path} route policy`).toHaveProperty(
              'Cache-Control',
            );
            expect(contract.headers, `${sample.method} ${sample.path} route policy`).toHaveProperty(
              'Pragma',
            );
          }
          const observed = responses[String(response.statusCode)]!;
          if (sample.method === 'HEAD') {
            expect(response.body).toBe('');
            expect(observed.content).toBeUndefined();
          } else {
            expect(response.headers['content-type']).toMatch(/^application\/json(?:;|$)/);
            expect(observed.content).toHaveProperty('application/json');
            expect(response.json().error.code).toBe('UNAUTHENTICATED');
          }
        }
      }
    } finally {
      await app.close();
    }
  });
  it('checks cache headers on successful and defensive authenticated handlers', async () => {
    const user = '11111111-1111-4111-8111-111111111111';
    const store = new MemoryApiKeyStore();
    store.users.add(user);
    const apiKeys = new ApiKeys(store);
    const authentication = new BearerAuthentication({
      apiKeys,
      accessTokens: { verify: async () => user },
    });
    const app = buildApp({
      config: loadConfig({ DATABASE_URL: 'fixture-only', LOG_LEVEL: 'silent' }),
      bearerAuth: { authentication, apiKeys },
    });
    const headers = { authorization: 'Bearer synthetic-token' };
    const doc = (await generateRuntimeOpenApi()) as unknown as Document;
    const check = (
      path: string,
      method: string,
      reply: { statusCode: number; headers: Record<string, unknown> },
      expected: number,
    ) => {
      expect(reply.statusCode).toBe(expected);
      expect(reply.headers['cache-control']).toBe('no-store');
      expect(reply.headers.pragma).toBe('no-cache');
      const documented = doc.paths[path]![method]!.responses[String(reply.statusCode)]!.headers;
      expect(documented).toHaveProperty('Cache-Control');
      expect(documented).toHaveProperty('Pragma');
    };
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/v1/auth/api-keys',
        headers,
        payload: { name: 'fixture' },
      });
      check('/v1/auth/api-keys', 'post', created, 201);
      const listed = await app.inject({ url: '/v1/auth/api-keys', headers });
      check('/v1/auth/api-keys', 'get', listed, 200);
      const invalid = await app.inject({
        method: 'POST',
        url: '/v1/auth/api-keys',
        headers,
        payload: { name: '' },
      });
      check('/v1/auth/api-keys', 'post', invalid, 400);
      const revoked = await app.inject({
        method: 'DELETE',
        url: `/v1/auth/api-keys/${created.json().id}`,
        headers,
      });
      check('/v1/auth/api-keys/{id}', 'delete', revoked, 204);
      expect(revoked.body).toBe('');
    } finally {
      await app.close();
    }
  });
});
