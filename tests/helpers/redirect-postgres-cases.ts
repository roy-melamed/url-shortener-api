import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { buildRuntimeApp } from '../../src/platform/http-runtime.ts';
import { loadConfig } from '../../src/platform/config.ts';
import {
  PostgresRedirectStore,
  RedirectService,
  type ClickMessage,
  type RedirectStore,
} from '../../src/redirect/service.ts';
import { runtimeFixtureEnvironment, runtimeFixtureTokens } from './http-runtime-environment.ts';

export function registerRedirectPostgresCases(getPool: () => Pool): void {
  describe('URL-13 real PostgreSQL two-instance redirect integration', () => {
    const apps: FastifyInstance[] = [];
    afterEach(async () => {
      await Promise.all(apps.splice(0).map((app) => app.close()));
    });
    it('bounds real saturated pool checkout and drains waiters without admitting stale responses', async () => {
      const base = getPool();
      const url = new URL(process.env.TEST_ACCOUNT_DATABASE_URL!);
      const schema = (await base.query('SELECT current_schema() AS schema')).rows[0]
        .schema as string;
      if (
        url.hostname !== '127.0.0.1' ||
        url.pathname !== '/account_auth_test' ||
        !/^account_fixture_[0-9a-f]+$/.test(schema)
      )
        throw new Error('Dedicated fixture required');
      url.searchParams.set('options', `-c search_path=${schema},public`);
      const pool = new Pool({
        connectionString: url.toString(),
        max: 1,
        connectionTimeoutMillis: 250,
        statement_timeout: 1000,
      });
      const client = await pool.connect();
      const enqueue = {
        enqueue: async (_message: ClickMessage) => {
          throw new Error('unexpected');
        },
      };
      try {
        const service = new RedirectService({
          store: new PostgresRedirectStore(pool),
          producer: enqueue,
        });
        await expect(service.resolve('Missing', '192.0.2.1')).rejects.toMatchObject({
          statusCode: 503,
        });
        expect(pool.waitingCount).toBe(0);
        client.release();
        await expect(service.resolve('Missing', '192.0.2.1')).rejects.toMatchObject({
          statusCode: 404,
        });
      } finally {
        if (pool.idleCount === 0 && pool.totalCount > 0) client.release();
        await pool.end();
      }
    }, 10_000);
    it('tracks committed management state across instances, expiry and cache boundaries without leaking privacy data', async () => {
      const pool = getPool(),
        user = randomUUID();
      const url = new URL(process.env.TEST_ACCOUNT_DATABASE_URL!);
      const schema = (await pool.query('SELECT current_schema() AS schema')).rows[0]
        .schema as string;
      if (
        url.hostname !== '127.0.0.1' ||
        url.pathname !== '/account_auth_test' ||
        !/^account_fixture_[0-9a-f]+$/.test(schema)
      )
        throw new Error('Dedicated fixture required');
      url.searchParams.set('options', `-c search_path=${schema},public`);
      await pool.query('INSERT INTO users (id,email,email_verified_at) VALUES ($1,$2,now())', [
        user,
        `${user}@example.invalid`,
      ]);
      const runtime = buildRuntimeApp(
        runtimeFixtureEnvironment({ DATABASE_URL: url.toString() }),
      ).app;
      apps.push(runtime);
      const headers = {
        authorization: `Bearer ${await runtimeFixtureTokens.issue(user, new Date())}`,
      };
      const events: ClickMessage[] = [];
      let monotonic = 0,
        wall = Date.parse('2026-01-01T00:00:00Z'),
        queries = 0;
      const pg = new PostgresRedirectStore(pool);
      const store: RedirectStore = {
        lookup: async (slug, cached) => {
          queries++;
          return pg.lookup(slug, cached);
        },
      };
      const make = () => {
        const redirect = new RedirectService({
          store,
          monotonic: () => monotonic,
          wall: () => wall,
          geo: () => 'US',
          producer: {
            enqueue: async (message) => {
              events.push(message);
            },
          },
        });
        const app = buildApp({
          config: loadConfig({ DATABASE_URL: 'fixture-only', LOG_LEVEL: 'silent' }),
          redirect,
        });
        apps.push(app);
        return app;
      };
      const a = make(),
        b = make();
      const create = async (slug: string) => {
        const response = await runtime.inject({
          method: 'POST',
          url: '/v1/links',
          headers,
          payload: { slug, destinationUrl: 'https://destination.example.invalid/a b' },
        });
        expect(response.statusCode).toBe(201);
        return response.json<{ id: string }>().id;
      };
      const id = await create('CacheTest');
      const request = (app: FastifyInstance, slug = 'CacheTest', method: 'GET' | 'HEAD' = 'GET') =>
        app.inject({
          method,
          url: `/${slug}`,
          headers: { referer: 'https://www.example.invalid/path?secret=hidden' },
          remoteAddress: '192.0.2.100',
        });
      const first = await request(a);
      expect(first.statusCode).toBe(302);
      expect(first.headers.location).toBe('https://destination.example.invalid/a%20b');
      expect(first.headers['cache-control']).toBe('no-store');
      expect((await request(b)).statusCode).toBe(302);
      const count = queries;
      const head = await request(a, 'CacheTest', 'HEAD');
      expect(head.statusCode).toBe(302);
      expect(head.body).toBe('');
      expect(queries).toBe(count + 1);
      const toggle = (disabled: boolean) =>
        runtime.inject({
          method: 'PUT',
          url: `/v1/links/${id}/disabled`,
          headers,
          payload: { disabled },
        });
      let release!: () => void;
      let observed!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const snapshot = new Promise<void>((resolve) => {
        observed = resolve;
      });
      let delayFirst = true;
      const delayedStore: RedirectStore = {
        lookup: async (slug, cached) => {
          const result = await pg.lookup(slug, cached);
          if (delayFirst) {
            delayFirst = false;
            observed();
            await held;
          }
          return result;
        },
      };
      const delayedApp = buildApp({
        config: loadConfig({ DATABASE_URL: 'fixture-only', LOG_LEVEL: 'silent' }),
        redirect: new RedirectService({
          store: delayedStore,
          monotonic: () => monotonic,
          wall: () => wall,
        }),
      });
      apps.push(delayedApp);
      const oldRead = request(delayedApp);
      await snapshot;
      expect((await toggle(true)).statusCode).toBe(204);
      expect((await request(delayedApp)).statusCode).toBe(503);
      expect((await request(b)).statusCode).toBe(404);
      release();
      expect((await oldRead).statusCode).toBe(302);
      expect((await request(delayedApp)).statusCode).toBe(404);
      expect((await toggle(false)).statusCode).toBe(204);
      expect((await request(delayedApp)).statusCode).toBe(302);
      expect((await toggle(true)).statusCode).toBe(204);
      expect((await request(a)).statusCode).toBe(404);
      expect((await request(b)).statusCode).toBe(404);
      const disabledHead = await request(a, 'CacheTest', 'HEAD');
      expect(disabledHead.statusCode).toBe(404);
      expect(disabledHead.body).toBe('');
      expect(disabledHead.headers.location).toBeUndefined();
      expect((await toggle(false)).statusCode).toBe(204);
      expect((await request(a)).statusCode).toBe(302);
      expect((await toggle(true)).statusCode).toBe(204);
      expect((await toggle(false)).statusCode).toBe(204);
      expect((await request(b)).statusCode).toBe(302);
      expect(
        (
          await runtime.inject({
            method: 'PATCH',
            url: `/v1/links/${id}`,
            headers,
            payload: { destinationUrl: 'https://new.example.invalid/' },
          })
        ).statusCode,
      ).toBe(200);
      expect((await request(a)).headers.location).toBe('https://new.example.invalid/');
      await pool.query('UPDATE links SET expires_at=$2 WHERE id=$1', [id, new Date(wall + 1000)]);
      expect((await request(a)).statusCode).toBe(302);
      wall += 1000;
      const expired = await request(a);
      expect(expired.statusCode).toBe(410);
      expect(expired.headers.location).toBeUndefined();
      expect(expired.headers['cache-control']).toBe('no-store');
      expect((await request(a, 'NeverSeen')).statusCode).toBe(404);
      await create('NeverSeen');
      monotonic += 29_999;
      expect((await request(a, 'NeverSeen')).statusCode).toBe(404);
      monotonic++;
      expect((await request(a, 'NeverSeen')).statusCode).toBe(302);
      const deleteId = await create('DeleteMe');
      expect((await request(b, 'DeleteMe')).statusCode).toBe(302);
      expect(
        (
          await runtime.inject({
            method: 'PUT',
            url: `/v1/links/${deleteId}/disabled`,
            headers,
            payload: { disabled: true },
          })
        ).statusCode,
      ).toBe(204);
      expect(
        (await runtime.inject({ method: 'DELETE', url: `/v1/links/${deleteId}`, headers }))
          .statusCode,
      ).toBe(204);
      expect((await request(b, 'DeleteMe')).statusCode).toBe(404);
      monotonic += 59_999;
      expect((await request(b, 'DeleteMe')).statusCode).toBe(404);
      monotonic++;
      expect((await request(b, 'DeleteMe')).statusCode).toBe(404);
      expect((await a.inject({ url: '/healthz' })).statusCode).toBe(200);
      expect((await request(a, 'bad-slug')).statusCode).toBe(404);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(events.length).toBeGreaterThan(0);
      for (const event of events) {
        expect(Object.keys(event).sort()).toEqual([
          'countryCode',
          'day',
          'eventId',
          'linkId',
          'referrerHost',
        ]);
        expect(event.eventId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
        expect(event.countryCode).toBe('US');
        expect(event.referrerHost).toBe('example.invalid');
        expect(JSON.stringify(event)).not.toContain('192.0.2.100');
        expect(JSON.stringify(event)).not.toContain('secret');
      }
    }, 30_000);
  });
}
