import { generateKeyPairSync } from 'node:crypto';
import { Ajv } from 'ajv';
import addFormats from 'ajv-formats';
import type { Pool } from 'pg';
import type { LightMyRequestResponse } from 'fastify';
import { describe, expect, it } from 'vitest';
import { buildRuntimeApp } from '../../src/platform/http-runtime.ts';
import { runtimeFixtureEnvironment } from './http-runtime-environment.ts';
import { generateRuntimeOpenApi } from '../contract/offline-generator.ts';

export function registerAccountContractPostgresCases(getPool: () => Pool) {
  describe('actual account-enabled contract parity', () => {
    it('matches real account response status, JSON/bodyless and cache headers', async () => {
      const pool = getPool();
      const database = new URL(process.env.TEST_ACCOUNT_DATABASE_URL!);
      const schema = (await pool.query('SELECT current_schema() AS schema')).rows[0]
        .schema as string;
      if (
        database.hostname !== '127.0.0.1' ||
        database.pathname !== '/account_auth_test' ||
        !/^account_fixture_[0-9a-f]+$/.test(schema)
      )
        throw new Error('Dedicated runtime fixture required.');
      database.searchParams.set('options', `-c search_path=${schema},public`);
      const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const messages: string[] = [];
      const { app } = buildRuntimeApp(
        runtimeFixtureEnvironment({
          DATABASE_URL: database.toString(),
          JWT_PUBLIC_KEY_PEM: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        }),
        undefined,
        {
          privateKeyPem: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
          verificationEndpoint: 'https://short.example.invalid/v1/auth/emails/verify',
          mailFrom: 'noreply@example.invalid',
          mailTimeoutMs: 1000,
          mailTransport: {
            sendMail: async (message) => {
              messages.push(message.text);
            },
          },
          emailTokenTtlMs: 60_000,
          refreshTokenTtlMs: 120_000,
        },
      );
      const document = await generateRuntimeOpenApi(undefined, 'accounts');
      const paths = document.paths as Record<
        string,
        Record<
          string,
          {
            responses: Record<
              string,
              { headers?: Record<string, unknown>; content?: Record<string, { schema: object }> }
            >;
          }
        >
      >;
      const ajv = new Ajv({ strict: false });
      (addFormats as unknown as (instance: Ajv) => void)(ajv);
      const registration = paths['/v1/users']!.post! as unknown as {
        requestBody: { content: { 'application/json': { schema: object } } };
        responses: { '201': { content: { 'application/json': { schema: object } } } };
      };
      const validInput = ajv.compile(registration.requestBody.content['application/json'].schema);
      const validCreated = ajv.compile(
        registration.responses['201'].content['application/json'].schema,
      );
      const check = (
        path: string,
        method: string,
        expected: number,
        reply: LightMyRequestResponse,
      ) => {
        expect(reply.statusCode).toBe(expected);
        expect(reply.headers['cache-control']).toBe('no-store');
        expect(reply.headers.pragma).toBe('no-cache');
        const response = paths[path]![method]!.responses[String(reply.statusCode)]!;
        expect(response.headers).toHaveProperty('Cache-Control');
        expect(response.headers).toHaveProperty('Pragma');
        if (expected === 204) {
          expect(reply.body).toBe('');
          expect(response.content).toBeUndefined();
        } else {
          expect(reply.headers['content-type']).toMatch(/^application\/json(?:;|$)/);
          const validate = ajv.compile(response.content!['application/json']!.schema);
          expect(validate(reply.json()), JSON.stringify(validate.errors)).toBe(true);
        }
      };
      try {
        const payload = { email: 'contract@example.invalid', password: 'synthetic-long-password' };
        const registered = await app.inject({ method: 'POST', url: '/v1/users', payload });
        check('/v1/users', 'post', 201, registered);
        expect(registered.json().emailVerified).toBe(false);
        expect(validCreated(registered.json())).toBe(true);
        expect(validCreated({ ...registered.json(), emailVerified: true })).toBe(false);
        for (const [index, password, schemaAccepts, status] of [
          [7, 'a'.repeat(5), false, 400],
          [0, 'a'.repeat(11), true, 400],
          [1, 'a'.repeat(12), true, 201],
          [2, '😀'.repeat(5), false, 400],
          [3, '😀'.repeat(6), true, 201],
          [4, `${'😀'.repeat(5)}a`, true, 400],
          [5, '😀'.repeat(64), true, 201],
          [6, '😀'.repeat(65), true, 201],
          [8, '😀'.repeat(128), true, 201],
          [9, '😀'.repeat(129), false, 400],
        ] as const) {
          const boundary = { email: `boundary${index}@example.invalid`, password };
          expect(validInput(boundary)).toBe(schemaAccepts);
          const reply = await app.inject({ method: 'POST', url: '/v1/users', payload: boundary });
          check('/v1/users', 'post', status, reply);
          if (status === 201) expect(reply.json().emailVerified).toBe(false);
        }
        const duplicate = await app.inject({ method: 'POST', url: '/v1/users', payload });
        check('/v1/users', 'post', 409, duplicate);
        const badBody = await app.inject({
          method: 'POST',
          url: '/v1/users',
          payload: { email: 'bad' },
        });
        check('/v1/users', 'post', 400, badBody);
        const invalid = await app.inject({
          method: 'POST',
          url: '/v1/auth/sessions',
          payload: { ...payload, password: 'wrong-password' },
        });
        check('/v1/auth/sessions', 'post', 401, invalid);
        const login = await app.inject({ method: 'POST', url: '/v1/auth/sessions', payload });
        check('/v1/auth/sessions', 'post', 200, login);
        const session = login.json() as { accessToken: string; refreshToken: string };
        const verification = JSON.parse(messages[0]!.split('\n')[1]!) as { token: string };
        const verified = await app.inject({
          method: 'POST',
          url: '/v1/auth/emails/verify',
          payload: verification,
        });
        check('/v1/auth/emails/verify', 'post', 204, verified);
        const replay = await app.inject({
          method: 'POST',
          url: '/v1/auth/emails/verify',
          payload: verification,
        });
        check('/v1/auth/emails/verify', 'post', 401, replay);
        const refresh = await app.inject({
          method: 'POST',
          url: '/v1/auth/tokens/refresh',
          payload: { token: session.refreshToken },
        });
        check('/v1/auth/tokens/refresh', 'post', 200, refresh);
        const badRefresh = await app.inject({
          method: 'POST',
          url: '/v1/auth/tokens/refresh',
          payload: { token: 'bad' },
        });
        check('/v1/auth/tokens/refresh', 'post', 401, badRefresh);
        const anonymous = await app.inject({ method: 'DELETE', url: '/v1/me' });
        check('/v1/me', 'delete', 401, anonymous);
        const deleted = await app.inject({
          method: 'DELETE',
          url: '/v1/me',
          headers: { authorization: `Bearer ${session.accessToken}` },
        });
        check('/v1/me', 'delete', 204, deleted);
        expect((await app.inject({ url: '/v1/me' })).statusCode).toBe(404);
      } finally {
        await app.close();
      }
    }, 30_000);
  });
}
