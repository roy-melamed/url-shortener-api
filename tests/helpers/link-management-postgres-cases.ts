import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildRuntimeApp } from '../../src/platform/http-runtime.ts';
import { runtimeFixtureEnvironment, runtimeFixtureTokens } from './http-runtime-environment.ts';

export function registerLinkManagementPostgresCases(getPool: () => Pool): void {
  describe('URL-12 management over the real migrated PostgreSQL runtime', () => {
    const apps: FastifyInstance[] = [];
    afterEach(async () => {
      await Promise.all(apps.splice(0).map((app) => app.close()));
    });
    async function fixture() {
      const pool = getPool(),
        owner = randomUUID(),
        other = randomUUID(),
        now = new Date();
      const database = new URL(process.env.TEST_ACCOUNT_DATABASE_URL!);
      const schema = (await pool.query('SELECT current_schema() AS schema')).rows[0]
        .schema as string;
      if (
        database.hostname !== '127.0.0.1' ||
        database.pathname !== '/account_auth_test' ||
        !/^account_fixture_[0-9a-f]+$/.test(schema)
      )
        throw new Error('Dedicated disposable PostgreSQL fixture required.');
      database.searchParams.set('options', `-c search_path=${schema},public`);
      for (const user of [owner, other])
        await pool.query('INSERT INTO users (id,email,email_verified_at) VALUES ($1,$2,$3)', [
          user,
          `${user}@example.invalid`,
          now,
        ]);
      const { app } = buildRuntimeApp(
        runtimeFixtureEnvironment({ DATABASE_URL: database.toString() }),
      );
      apps.push(app);
      const jwt = await runtimeFixtureTokens.issue(owner, now),
        otherJwt = await runtimeFixtureTokens.issue(other, now);
      const headers = { authorization: `Bearer ${jwt}` },
        otherHeaders = { authorization: `Bearer ${otherJwt}` };
      const key = await app.inject({
        method: 'POST',
        url: '/v1/auth/api-keys',
        headers,
        payload: { name: 'management' },
      });
      expect(key.statusCode).toBe(201);
      const keyHeaders = { authorization: `Bearer ${key.json().key as string}` };
      const create = async (slug: string, h = headers) => {
        const r = await app.inject({
          method: 'POST',
          url: '/v1/links',
          headers: h,
          payload: {
            slug,
            destinationUrl: 'https://destination.example.invalid/',
            expiresAt: '2099-01-01T00:00:00Z',
          },
        });
        expect(r.statusCode).toBe(201);
        return r.json<{ id: string; slug: string; shortUrl: string }>();
      };
      return { pool, app, owner, other, headers, otherHeaders, keyHeaders, create };
    }
    it('supports owner pagination, API key access, real edits, idempotent disable and revision with negatives', async () => {
      const f = await fixture(),
        a = await f.create('ManagementA'),
        b = await f.create('ManagementB'),
        other = await f.create('OtherLink', f.otherHeaders);
      const page = await f.app.inject({ url: '/v1/links?pageSize=1', headers: f.headers });
      expect(page.statusCode).toBe(200);
      expect(page.json().links).toHaveLength(1);
      const invalidCursor = Buffer.from(
        JSON.stringify({ time: '0000-01-01T00:00:00.123456Z', id: a.id }),
      ).toString('base64url');
      const invalidPage = await f.app.inject({
        url: `/v1/links?cursor=${invalidCursor}`,
        headers: f.headers,
      });
      expect(invalidPage.statusCode).toBe(400);
      expect(invalidPage.json().error.code).toBe('VALIDATION_ERROR');
      const cursor = page.json().nextCursor as string;
      const page2 = await f.app.inject({
        url: `/v1/links?pageSize=1&cursor=${cursor}`,
        headers: f.keyHeaders,
      });
      expect(page2.statusCode).toBe(200);
      expect(new Set([page.json().links[0].id, page2.json().links[0].id])).toEqual(
        new Set([a.id, b.id]),
      );
      const scoped = await f.app.inject({
        url: `/v1/links?pageSize=100&cursor=${cursor}`,
        headers: f.otherHeaders,
      });
      expect(scoped.json().links.every((link: { id: string }) => link.id === other.id)).toBe(true);
      expect(
        (await f.app.inject({ url: '/v1/links?pageSize=101', headers: f.headers })).statusCode,
      ).toBe(400);
      expect(
        (await f.app.inject({ url: '/v1/links?cursor=invalid', headers: f.headers })).statusCode,
      ).toBe(400);
      const base = `/v1/links/${a.id}`;
      const state = async () =>
        (
          await f.pool.query(
            'SELECT disabled_at, redirect_revision::text, expires_at, destination_url FROM links WHERE id=$1',
            [a.id],
          )
        ).rows[0];
      const initial = await state();
      expect(initial.redirect_revision).toBe('0');
      for (const method of ['GET', 'PATCH', 'DELETE', 'PUT'] as const) {
        const isPut = method === 'PUT';
        const response = await f.app.inject({
          method,
          url: base + (isPut ? '/disabled' : ''),
          headers: f.otherHeaders,
          ...(method === 'PATCH'
            ? { payload: { destinationUrl: 'https://evil.example.invalid' } }
            : isPut
              ? { payload: { disabled: true } }
              : {}),
        });
        expect(response.statusCode).toBe(403);
      }
      expect(await state()).toEqual(initial);
      expect((await f.app.inject({ method: 'DELETE', url: base })).statusCode).toBe(401);
      for (const payload of [{ disabled: 'true' }, { disabled: true, extra: 1 }, {}])
        expect(
          (
            await f.app.inject({
              method: 'PUT',
              url: `${base}/disabled`,
              headers: f.headers,
              payload,
            })
          ).statusCode,
        ).toBe(400);
      for (const payload of [
        { destinationUrl: 'javascript:alert(1)' },
        { destinationUrl: 'https://valid.example', expiresAt: null },
        {},
      ])
        expect(
          (await f.app.inject({ method: 'PATCH', url: base, headers: f.headers, payload }))
            .statusCode,
        ).toBe(400);
      expect(await state()).toEqual(initial);
      expect(
        (
          await f.app.inject({
            method: 'PUT',
            url: `${base}/disabled`,
            headers: f.keyHeaders,
            payload: { disabled: true },
          })
        ).statusCode,
      ).toBe(204);
      const disabled = await state();
      expect(disabled.redirect_revision).toBe('1');
      expect(disabled.disabled_at).not.toBeNull();
      expect((await f.app.inject({ url: base, headers: f.headers })).json().disabled).toBe(true);
      expect(
        (
          await f.app.inject({
            method: 'PUT',
            url: `${base}/disabled`,
            headers: f.otherHeaders,
            payload: { disabled: false },
          })
        ).statusCode,
      ).toBe(403);
      expect(await state()).toEqual(disabled);
      expect(
        (
          await f.app.inject({
            method: 'PUT',
            url: `${base}/disabled`,
            headers: f.headers,
            payload: { disabled: true },
          })
        ).statusCode,
      ).toBe(204);
      expect(await state()).toEqual(disabled);
      expect(
        (
          await f.app.inject({
            method: 'PATCH',
            url: base,
            headers: f.headers,
            payload: { destinationUrl: 'https://new.example.invalid/' },
          })
        ).statusCode,
      ).toBe(200);
      expect((await state()).redirect_revision).toBe('2');
      expect(
        (
          await f.app.inject({
            method: 'PATCH',
            url: base,
            headers: f.headers,
            payload: { destinationUrl: 'https://new.example.invalid/' },
          })
        ).statusCode,
      ).toBe(200);
      expect((await state()).redirect_revision).toBe('2');
      expect(
        (
          await f.app.inject({
            method: 'PUT',
            url: `${base}/disabled`,
            headers: f.headers,
            payload: { disabled: false },
          })
        ).statusCode,
      ).toBe(204);
      const enabled = await state();
      expect(enabled.redirect_revision).toBe('3');
      expect(enabled.disabled_at).toBeNull();
      expect(enabled.expires_at).toEqual(initial.expires_at);
      expect((await f.app.inject({ url: `${base}/qr`, headers: f.headers })).statusCode).toBe(200);
      expect(
        (await f.app.inject({ url: '/v1/links/not-a-uuid', headers: f.headers })).statusCode,
      ).toBe(400);
      expect(
        (await f.app.inject({ url: `/v1/links/${randomUUID()}`, headers: f.headers })).statusCode,
      ).toBe(404);
    });
    it('permanently deletes only target-link aggregates and preserves reservation; non-owner cannot delete or alter data', async () => {
      const f = await fixture(),
        target = await f.create('CascadeTarget'),
        control = await f.create('CascadeControl');
      const specs = [
        ['click_buckets_daily', '(link_id,day,count)', "($1,'2026-01-01',7)"],
        [
          'referrer_buckets_daily',
          '(link_id,day,referrer_host,count)',
          "($1,'2026-01-01','host',7)",
        ],
        ['country_buckets_daily', '(link_id,day,country_code,count)', "($1,'2026-01-01','US',7)"],
        ['referrer_totals', '(link_id,referrer_host,count)', "($1,'host',7)"],
        ['country_totals', '(link_id,country_code,count)', "($1,'US',7)"],
      ];
      for (const [table, columns, values] of specs)
        for (const link of [target, control])
          await f.pool.query(`INSERT INTO ${table} ${columns} VALUES ${values}`, [link.id]);
      await f.pool.query('UPDATE links SET click_count = 7 WHERE id = ANY($1::uuid[])', [
        [target.id, control.id],
      ]);
      const base = `/v1/links/${target.id}`;
      expect(
        (await f.app.inject({ method: 'DELETE', url: base, headers: f.otherHeaders })).statusCode,
      ).toBe(403);
      expect(
        (
          await f.app.inject({
            method: 'PUT',
            url: `${base}/disabled`,
            headers: f.headers,
            payload: { disabled: true },
          })
        ).statusCode,
      ).toBe(204);
      for (const [table] of specs)
        expect(
          (
            await f.pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE link_id=$1`, [
              target.id,
            ])
          ).rows[0].n,
        ).toBe(1);
      expect(
        (await f.app.inject({ method: 'DELETE', url: base, headers: f.headers })).statusCode,
      ).toBe(204);
      for (const [table] of specs) {
        expect(
          (
            await f.pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE link_id=$1`, [
              target.id,
            ])
          ).rows[0].n,
        ).toBe(0);
        expect(
          (
            await f.pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE link_id=$1`, [
              control.id,
            ])
          ).rows[0].n,
        ).toBe(1);
      }
      expect(
        (
          await f.pool.query('SELECT id, click_count::text FROM links WHERE id = ANY($1::uuid[])', [
            [target.id, control.id],
          ])
        ).rows,
      ).toEqual([{ id: control.id, click_count: '7' }]);
      expect(
        (await f.pool.query('SELECT slug FROM slug_reservations WHERE slug=$1', [target.slug]))
          .rows,
      ).toHaveLength(1);
      expect(
        (
          await f.app.inject({
            method: 'PUT',
            url: `${base}/disabled`,
            headers: f.headers,
            payload: { disabled: false },
          })
        ).statusCode,
      ).toBe(404);
    });
  });
}
