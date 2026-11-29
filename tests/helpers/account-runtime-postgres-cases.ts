import { generateKeyPairSync } from 'node:crypto';
import type { Context } from 'aws-lambda';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { buildRuntimeApp } from '../../src/platform/http-runtime.ts';
import { createHttpHandler } from '../../src/functions/http.ts';
import type { MailTransport } from '../../src/platform/verification-mail.ts';
import { runtimeFixtureEnvironment } from './http-runtime-environment.ts';

export function registerAccountRuntimePostgresCases(getPool: () => Pool): void {
  describe('explicit shared runtime account composition', () => {
    it.each(['local', 'lambda'] as const)(
      'exercises the %s path with a guarded store',
      async (path) => {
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
        const env = runtimeFixtureEnvironment({
          DATABASE_URL: database.toString(),
          JWT_PUBLIC_KEY_PEM: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        });
        const logOutput = vi.spyOn(process.stdout, 'write');
        const options = {
          privateKeyPem: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
          verificationEndpoint: 'https://short.example.invalid/v1/auth/emails/verify',
          mailFrom: 'noreply@example.invalid',
          mailTimeoutMs: 1000,
          mailTransport: {
            sendMail: async (message: Parameters<MailTransport['sendMail']>[0]) => {
              messages.push(message.text);
            },
          },
          emailTokenTtlMs: 60_000,
          refreshTokenTtlMs: 120_000,
        };
        let app: FastifyInstance;
        const bridge =
          path === 'lambda'
            ? createHttpHandler(env, options, (instance) => {
                app = instance;
              })
            : undefined;
        if (path === 'local') app = buildRuntimeApp(env, undefined, options).app;
        const request = async (
          method: 'POST' | 'DELETE',
          url: string,
          body?: object,
          token?: string,
        ) => {
          const headers = {
            ...(body ? { 'content-type': 'application/json' } : {}),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          };
          if (path === 'local') {
            const response = await app!.inject({
              method,
              url,
              headers,
              ...(body ? { payload: body } : {}),
            });
            return { status: response.statusCode, body: response.body };
          }
          const event = {
            version: '2.0',
            rawPath: url,
            rawQueryString: '',
            headers,
            requestContext: {
              accountId: 'local',
              apiId: 'local',
              domainName: 'local',
              http: {
                method,
                path: url,
                protocol: 'HTTP/1.1',
                sourceIp: '127.0.0.1',
                userAgent: 'fixture',
              },
              requestId: 'fixture',
              routeKey: `${method} ${url}`,
              stage: '$default',
              time: 'now',
              timeEpoch: 0,
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
            isBase64Encoded: false,
          };
          const response = await bridge!(event, {} as Context);
          return { status: response.statusCode, body: response.body };
        };
        try {
          const credentials = {
            email: `${path}@example.invalid`,
            password: 'fixture-password-long',
          };
          const registered = await request('POST', '/v1/users', credentials);
          expect(registered.status).toBe(201);
          expect(messages).toHaveLength(1);
          const verification = JSON.parse(messages[0]!.split('\n')[1]!) as { token: string };
          expect(
            (
              await request('POST', '/v1/auth/sessions', {
                ...credentials,
                password: 'incorrect-password',
              })
            ).status,
          ).toBe(401);
          const login = await request('POST', '/v1/auth/sessions', credentials);
          expect(login.status).toBe(200);
          const session = JSON.parse(login.body) as { accessToken: string; refreshToken: string };
          expect(
            (
              await request(
                'POST',
                '/v1/links',
                { destinationUrl: 'https://example.invalid/' },
                session.accessToken,
              )
            ).status,
          ).toBe(403);
          expect((await request('POST', '/v1/auth/emails/verify', verification)).status).toBe(204);
          expect((await request('POST', '/v1/auth/emails/verify', verification)).status).toBe(401);
          expect(
            (
              await request(
                'POST',
                '/v1/links',
                { destinationUrl: 'https://example.invalid/' },
                session.accessToken,
              )
            ).status,
          ).toBe(201);
          const link = (await pool.query('SELECT id FROM links')).rows[0].id;
          await pool.query('INSERT INTO click_buckets_daily VALUES($1,CURRENT_DATE,1)', [link]);
          const refresh = await request('POST', '/v1/auth/tokens/refresh', {
            token: session.refreshToken,
          });
          expect(refresh.status).toBe(200);
          expect(
            (await request('POST', '/v1/auth/tokens/refresh', { token: session.refreshToken }))
              .status,
          ).toBe(401);
          const keyReply = await request(
            'POST',
            '/v1/auth/api-keys',
            { name: 'fixture' },
            session.accessToken,
          );
          expect(keyReply.status).toBe(201);
          const apiKey = (JSON.parse(keyReply.body) as { key: string }).key;
          expect((await request('DELETE', '/v1/me', undefined, apiKey)).status).toBe(401);
          expect((await request('DELETE', '/v1/me')).status).toBe(401);
          expect((await request('DELETE', '/v1/me', undefined, session.accessToken)).status).toBe(
            204,
          );
          expect((await pool.query('SELECT count(*)::int AS count FROM links')).rows[0].count).toBe(
            0,
          );
          expect(
            (await pool.query('SELECT count(*)::int AS count FROM click_buckets_daily')).rows[0]
              .count,
          ).toBe(0);
          expect((await pool.query('SELECT count(*)::int AS count FROM users')).rows[0].count).toBe(
            0,
          );
          expect(
            (
              await request('POST', '/v1/users', {
                ...credentials,
                email: `expired-${path}@example.invalid`,
              })
            ).status,
          ).toBe(201);
          const expired = JSON.parse(messages[1]!.split('\n')[1]!) as { token: string };
          await pool.query(
            "UPDATE email_tokens SET expires_at = now() - interval '1 second' WHERE used_at IS NULL",
          );
          expect((await request('POST', '/v1/auth/emails/verify', expired)).status).toBe(401);
          const logs = logOutput.mock.calls.map(([chunk]) => String(chunk)).join('');
          expect(logs).toContain('request completed');
          for (const secret of [
            credentials.password,
            verification.token,
            session.accessToken,
            session.refreshToken,
            apiKey,
            expired.token,
          ]) {
            expect(logs).not.toContain(secret);
          }
        } finally {
          await app!.close();
          logOutput.mockRestore();
        }
      },
      30_000,
    );
    it('aborts stalled synthetic mail and rolls back registration with a sanitized error', async () => {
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
      let aborted = 0;
      let active = 0;
      const { app } = buildRuntimeApp(
        runtimeFixtureEnvironment({
          DATABASE_URL: database.toString(),
          JWT_PUBLIC_KEY_PEM: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        }),
        undefined,
        {
          privateKeyPem: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
          mailFrom: 'noreply@example.invalid',
          verificationEndpoint: 'https://short.example.invalid/v1/auth/emails/verify',
          emailTokenTtlMs: 60_000,
          refreshTokenTtlMs: 120_000,
          mailTimeoutMs: 25,
          mailTransport: {
            sendMail: async (_message, signal) => {
              active++;
              return new Promise<never>((_resolve, reject) => {
                signal.addEventListener(
                  'abort',
                  () => {
                    aborted++;
                    active--;
                    reject(new Error('sensitive synthetic mail transport detail'));
                  },
                  { once: true },
                );
              });
            },
          },
        },
      );
      try {
        const result = await app.inject({
          method: 'POST',
          url: '/v1/users',
          payload: { email: 'timeout@example.invalid', password: 'fixture-password-long' },
        });
        expect(result.statusCode).toBe(503);
        expect(result.body).not.toContain('sensitive synthetic mail transport detail');
        expect(result.body).not.toContain('fixture-password-long');
        expect(aborted).toBe(1);
        expect(active).toBe(0);
        expect((await pool.query('SELECT count(*)::int AS count FROM users')).rows[0].count).toBe(
          0,
        );
        expect(
          (await pool.query('SELECT count(*)::int AS count FROM email_tokens')).rows[0].count,
        ).toBe(0);
      } finally {
        await app.close();
      }
    }, 10_000);
  });
}
