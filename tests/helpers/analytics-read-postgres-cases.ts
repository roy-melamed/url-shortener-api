import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildRuntimeApp } from '../../src/platform/http-runtime.ts';
import { buildApp } from '../../src/app.ts';
import { AnalyticsRead } from '../../src/analytics/read.ts';
import { ApiKeys } from '../../src/auth/api-keys.ts';
import { BearerAuthentication } from '../../src/auth/bearer-auth.ts';
import { PostgresApiKeyStore } from '../../src/auth/postgres-api-key-store.ts';
import { loadConfig } from '../../src/platform/config.ts';
import { createLogger } from '../../src/platform/logger.ts';
import { InProcessRequestLimiter } from '../../src/platform/request-limiter.ts';
import { runtimeFixtureEnvironment, runtimeFixtureTokens } from './http-runtime-environment.ts';

export function registerAnalyticsReadPostgresCases(getPool: () => Pool): void {
  describe('URL-14 analytics read on migrated disposable PostgreSQL', () => {
    const apps: FastifyInstance[] = [];
    afterEach(async () => {
      await Promise.all(apps.splice(0).map((app) => app.close()));
    });
    async function fixture() {
      const pool = getPool(),
        owner = randomUUID(),
        other = randomUUID(),
        target = randomUUID(),
        zero = randomUUID(),
        control = randomUUID();
      const url = new URL(process.env.TEST_ACCOUNT_DATABASE_URL!);
      const schema = (await pool.query('SELECT current_schema() AS schema')).rows[0]
        .schema as string;
      if (
        url.hostname !== '127.0.0.1' ||
        url.pathname !== '/account_auth_test' ||
        !/^account_fixture_[0-9a-f]+$/.test(schema)
      )
        throw new Error('Dedicated fixture required');
      url.searchParams.set(
        'options',
        `-c search_path=${schema},public -c TimeZone=America/New_York`,
      );
      const zonePool = new Pool({ connectionString: url.toString(), max: 1 });
      try {
        expect((await zonePool.query('SHOW TIME ZONE')).rows[0].TimeZone).toBe('America/New_York');
      } finally {
        await zonePool.end();
      }
      for (const user of [owner, other])
        await pool.query('INSERT INTO users (id,email,email_verified_at) VALUES ($1,$2,now())', [
          user,
          `${user}@example.invalid`,
        ]);
      for (const [id, user, slug] of [
        [target, owner, 'ReadTarget'],
        [zero, owner, 'ReadZero'],
        [control, other, 'ReadControl'],
      ]) {
        await pool.query('INSERT INTO slug_reservations (slug) VALUES ($1)', [slug]);
        await pool.query(
          'INSERT INTO links (id,user_id,slug,destination_url) VALUES ($1,$2,$3,$4)',
          [id, user, slug, 'https://destination.example.invalid/?private=x'],
        );
      }
      await pool.query(
        "UPDATE links SET click_count='9007199254740993',disabled_at=now(),expires_at='2020-01-01' WHERE id=$1",
        [target],
      );
      await pool.query(
        "INSERT INTO referrer_totals (link_id,referrer_host,count) VALUES ($1,'z.example.invalid',1),($1,'a.example.invalid',9007199254740993),($2,'control.invalid',55)",
        [target, control],
      );
      await pool.query(
        "INSERT INTO country_totals (link_id,country_code,count) VALUES ($1,'ZZ',1),($1,'US',9007199254740992),($1,'CA',4),($2,'DE',55)",
        [target, control],
      );
      for (const [day, count] of [
        ['2026-03-07', '7'],
        ['2026-03-08', '9007199254740992'],
        ['2026-03-09', '2'],
        ['2026-03-10', '8'],
      ]) {
        await pool.query(
          "INSERT INTO referrer_buckets_daily (link_id,day,referrer_host,count) VALUES ($1,$2,'a.example.invalid',$3)",
          [target, day, count],
        );
        await pool.query(
          "INSERT INTO country_buckets_daily (link_id,day,country_code,count) VALUES ($1,$2,'ZZ',$3)",
          [target, day, count],
        );
      }
      const { app } = buildRuntimeApp(runtimeFixtureEnvironment({ DATABASE_URL: url.toString() }));
      apps.push(app);
      const ownerHeaders = {
        authorization: `Bearer ${await runtimeFixtureTokens.issue(owner, new Date())}`,
      };
      const otherHeaders = {
        authorization: `Bearer ${await runtimeFixtureTokens.issue(other, new Date())}`,
      };
      const key = await app.inject({
        method: 'POST',
        url: '/v1/auth/api-keys',
        headers: ownerHeaders,
        payload: { name: 'analytics' },
      });
      expect(key.statusCode).toBe(201);
      const keyHeaders = { authorization: `Bearer ${key.json().key as string}` };
      return {
        pool,
        app,
        owner,
        other,
        target,
        zero,
        control,
        ownerHeaders,
        otherHeaders,
        keyHeaders,
        keyId: key.json().id as string,
      };
    }
    it('uses one analytics statement for owner, non-owner and missing without returning aggregates on a miss', async () => {
      const f = await fixture();
      const calls: unknown[] = [];
      const rows: unknown[] = [];
      const tracked = {
        query: async (text: string, values: unknown[]) => {
          calls.push(values);
          const result = await f.pool.query(text, values);
          rows.push(result.rows[0]);
          return result;
        },
      } as unknown as Pick<Pool, 'query'>;
      const analytics = new AnalyticsRead(tracked);
      const owned = await analytics.get(f.target, f.owner, null);
      expect(owned.totalClicks).toBe('9007199254740993');
      expect(calls).toHaveLength(1);
      await expect(analytics.get(f.target, f.other, null)).rejects.toMatchObject({
        statusCode: 403,
      });
      expect(calls).toHaveLength(2);
      expect(rows[1]).toEqual({
        present: true,
        owned: false,
        totalClicks: null,
        referrerBreakdown: null,
        countryBreakdown: null,
      });
      await expect(analytics.get(randomUUID(), f.owner, null)).rejects.toMatchObject({
        statusCode: 404,
      });
      expect(calls).toHaveLength(3);
      expect(rows[2]).toEqual({
        present: false,
        owned: false,
        totalClicks: null,
        referrerBreakdown: null,
        countryBreakdown: null,
      });
    });
    it('returns lossless independent all-time and UTC half-open breakdowns for JWT and API key', async () => {
      const f = await fixture(),
        path = `/v1/links/${f.target}/analytics`;
      const all = await f.app.inject({ url: path, headers: f.ownerHeaders });
      expect(all.statusCode).toBe(200);
      expect(all.headers['cache-control']).toBe('no-store');
      expect(all.json()).toEqual({
        totalClicks: '9007199254740993',
        referrerBreakdown: [
          { referrerHost: 'a.example.invalid', count: '9007199254740993' },
          { referrerHost: 'z.example.invalid', count: '1' },
        ],
        countryBreakdown: [
          { country: 'CA', label: 'CA', count: '4' },
          { country: 'US', label: 'US', count: '9007199254740992' },
          { country: null, label: 'unknown', count: '1' },
        ],
      });
      expect((await f.app.inject({ url: path, headers: f.keyHeaders })).json()).toEqual(all.json());
      const range = await f.app.inject({
        url: `${path}?from=2026-03-08&to=2026-03-10`,
        headers: f.ownerHeaders,
      });
      expect(range.statusCode).toBe(200);
      expect(range.json()).toEqual({
        totalClicks: '9007199254740993',
        referrerBreakdown: [{ referrerHost: 'a.example.invalid', count: '9007199254740994' }],
        countryBreakdown: [{ country: null, label: 'unknown', count: '9007199254740994' }],
      });
      for (const query of ['?from=2024-02-29&to=2024-03-01', '?from=2026-01-01&to=2026-01-31']) {
        const empty = await f.app.inject({ url: `${path}${query}`, headers: f.ownerHeaders });
        expect(empty.statusCode).toBe(200);
        expect(empty.json()).toEqual({
          totalClicks: '9007199254740993',
          referrerBreakdown: [],
          countryBreakdown: [],
        });
      }
      expect(
        (
          await f.app.inject({ url: `/v1/links/${f.zero}/analytics`, headers: f.ownerHeaders })
        ).json(),
      ).toEqual({ totalClicks: '0', referrerBreakdown: [], countryBreakdown: [] });
      expect(JSON.stringify(all.json())).not.toContain('ZZ');
      expect(JSON.stringify(all.json())).not.toContain('private');
      expect(JSON.stringify(all.json())).not.toContain('control.invalid');
    });
    it('denies unauthorized, malformed, invalid range, missing, deleted and revoked key requests', async () => {
      const f = await fixture(),
        path = `/v1/links/${f.target}/analytics`;
      expect((await f.app.inject({ url: path })).statusCode).toBe(401);
      expect(
        (await f.app.inject({ url: path, headers: { authorization: 'Bearer invalid' } }))
          .statusCode,
      ).toBe(401);
      const denied = await f.app.inject({ url: path, headers: f.otherHeaders });
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error.code).toBe('FORBIDDEN');
      expect(JSON.stringify(denied.json())).not.toContain('9007199254740993');
      expect(
        (await f.app.inject({ url: '/v1/links/invalid/analytics', headers: f.ownerHeaders }))
          .statusCode,
      ).toBe(400);
      expect(
        (
          await f.app.inject({
            url: `/v1/links/${randomUUID()}/analytics`,
            headers: f.ownerHeaders,
          })
        ).statusCode,
      ).toBe(404);
      for (const query of [
        '?from=2026-01-01',
        '?to=2026-01-02',
        '?from=2026-01-01&to=2026-02-01',
        '?from=2026-01-01&to=2026-01-01',
        '?from=2026-01-02&to=2026-01-01',
        '?from=2026-02-30&to=2026-03-01',
        '?from=0000-01-01&to=0000-01-02',
        '?from=2026-01-01&from=2026-01-02&to=2026-01-03',
        '?x=1',
        '?from=2026-01-01T00%3A00%3A00Z&to=2026-01-02',
      ]) {
        const response = await f.app.inject({ url: path + query, headers: f.ownerHeaders });
        expect(response.statusCode).toBe(400);
        expect(response.json().error.code).toBe('VALIDATION_ERROR');
      }
      await f.pool.query('DELETE FROM links WHERE id=$1', [f.target]);
      expect((await f.app.inject({ url: path, headers: f.ownerHeaders })).statusCode).toBe(404);
      await f.pool.query('UPDATE api_keys SET revoked_at=now() WHERE id=$1', [f.keyId]);
      expect(
        (await f.app.inject({ url: `/v1/links/${f.zero}/analytics`, headers: f.keyHeaders }))
          .statusCode,
      ).toBe(401);
    });
    it('does not expose invalid stored host data or private inputs in real query completion logs', async () => {
      const f = await fixture();
      const lines: string[] = [];
      const config = loadConfig({ DATABASE_URL: 'fixture-only', LOG_LEVEL: 'silent' });
      const logger = createLogger(config, {
        destination: {
          write(chunk: string) {
            lines.push(chunk);
          },
        },
      });
      const apiKeys = new ApiKeys(new PostgresApiKeyStore(f.pool));
      const authentication = new BearerAuthentication({
        apiKeys,
        accessTokens: runtimeFixtureTokens,
      });
      const app = buildApp({
        config,
        logger,
        analytics: new AnalyticsRead(f.pool),
        bearerAuth: { authentication, apiKeys },
        requestLimiter: new InProcessRequestLimiter(),
      });
      apps.push(app);
      const path = `/v1/links/${f.target}/analytics`;
      const success = await app.inject({
        url: `${path}?from=2026-03-08&to=2026-03-10`,
        headers: {
          ...f.ownerHeaders,
          referer: 'https://example.invalid/?private=secret',
          'x-request-id': 'analytics-privacy',
        },
        remoteAddress: '192.0.2.45',
      });
      expect(success.statusCode).toBe(200);
      const completion = lines
        .map((line) => JSON.parse(line))
        .filter((line) => line.requestId === 'analytics-privacy');
      expect(completion).toHaveLength(1);
      expect(lines.join('')).not.toContain('192.0.2.45');
      expect(lines.join('')).not.toContain('private');
      expect(lines.join('')).not.toContain('2026-03-08');
      expect(lines.join('')).not.toContain('9007199254740993');
      await f.pool.query(
        "INSERT INTO referrer_totals (link_id,referrer_host,count) VALUES ($1,'192.0.2.10',1)",
        [f.target],
      );
      const rejected = await app.inject({ url: path, headers: f.ownerHeaders });
      expect(rejected.statusCode).toBe(503);
      expect(rejected.json().error.code).toBe('INTERNAL');
      expect(rejected.body).not.toContain('192.0.2.10');
    });
    it('applies authenticated quota and retry guidance to the real route', async () => {
      const f = await fixture(),
        path = `/v1/links/${f.zero}/analytics`;
      for (let i = 0; i < 100; i++)
        expect((await f.app.inject({ url: path, headers: f.keyHeaders })).statusCode).toBe(200);
      const denied = await f.app.inject({ url: path, headers: f.keyHeaders });
      expect(denied.statusCode).toBe(429);
      expect(denied.headers['retry-after']).toBeDefined();
      expect(denied.json().error.code).toBe('RATE_LIMITED');
    }, 30_000);
  });
}
