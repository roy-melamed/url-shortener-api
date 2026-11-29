import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { ClickAggregator } from '../../src/analytics/aggregate.ts';
import { BoundedClickAggregator } from '../../src/analytics/bounded-aggregate.ts';
import { AnalyticsMaintenance } from '../../src/analytics/maintenance.ts';
import { ulid } from '../../src/platform/ulid.ts';
import type { ClickMessage } from '../../src/redirect/service.ts';
import { RedirectService } from '../../src/redirect/service.ts';

export function registerAnalyticsPostgresCases(getPool: () => Pool): void {
  describe('URL-14 disposable PostgreSQL aggregation and maintenance', () => {
    async function fixture() {
      const pool = getPool();
      await pool.query('TRUNCATE click_event_dedup');
      await pool.query('TRUNCATE idempotency_records');
      const user = randomUUID(),
        link = randomUUID(),
        other = randomUUID();
      await pool.query('INSERT INTO users (id,email) VALUES ($1,$2)', [
        user,
        `${user}@example.invalid`,
      ]);
      for (const [id, slug] of [
        [link, 'AggTarget'],
        [other, 'AggControl'],
      ]) {
        await pool.query('INSERT INTO slug_reservations (slug) VALUES ($1)', [slug]);
        await pool.query(
          'INSERT INTO links (id,user_id,slug,destination_url) VALUES ($1,$2,$3,$4)',
          [id, user, slug, 'https://example.invalid/'],
        );
      }
      return { pool, link, other, aggregator: new ClickAggregator(pool) };
    }
    const message = (linkId: string): ClickMessage => ({
      eventId: ulid(),
      linkId,
      day: '2026-01-10',
      referrerHost: 'example.invalid',
      countryCode: 'ZZ',
    });
    it('confirms the bounded real transaction and deduplicates a replay', async () => {
      const f = await fixture();
      const event = message(f.link);
      const bounded = new BoundedClickAggregator(f.pool);
      expect(await bounded.aggregate([event])).toEqual({ accepted: 1, duplicates: 0, orphaned: 0 });
      expect(await bounded.aggregate([event])).toEqual({ accepted: 0, duplicates: 1, orphaned: 0 });
      expect(
        (await f.pool.query('SELECT click_count::text AS n FROM links WHERE id=$1', [f.link])).rows,
      ).toEqual([{ n: '1' }]);
      expect(
        (
          await f.pool.query('SELECT count(*)::int AS n FROM click_event_dedup WHERE event_id=$1', [
            event.eventId,
          ])
        ).rows,
      ).toEqual([{ n: 1 }]);
    });
    it('treats a withheld real COMMIT reply as ambiguous and replay cannot double count', async () => {
      const f = await fixture();
      const event = message(f.link);
      let committed!: () => void;
      let deliver!: () => void;
      const commitReached = new Promise<void>((resolve) => {
        committed = resolve;
      });
      const replyGate = new Promise<void>((resolve) => {
        deliver = resolve;
      });
      const releases: Array<Error | undefined> = [];
      const tracked = {
        connect: async () => {
          const client = await f.pool.connect();
          return {
            query: async (sql: string, values?: unknown[]) => {
              const result = await client.query(sql, values);
              if (sql === 'COMMIT') {
                committed();
                await replyGate;
              }
              return result;
            },
            release: (error?: Error) => {
              releases.push(error);
              client.release(error);
            },
          };
        },
      } as unknown as Pick<Pool, 'connect'>;
      let acknowledged = false;
      const worker = new BoundedClickAggregator(tracked, {
        totalMs: 1000,
        checkoutMs: 500,
        statementMs: 500,
        lockMs: 250,
        idleTransactionMs: 1000,
      });
      const attempt = worker.aggregate([event]).then(() => {
        acknowledged = true;
      });
      try {
        await commitReached;
        await expect(attempt).rejects.toMatchObject({ name: 'BatchDeadlineError' });
        expect(acknowledged).toBe(false);
        expect(releases).toHaveLength(1);
        expect(releases[0]).toMatchObject({ name: 'BatchDeadlineError' });
      } finally {
        deliver();
      }
      expect(
        (await f.pool.query('SELECT click_count::text AS n FROM links WHERE id=$1', [f.link])).rows,
      ).toEqual([{ n: '1' }]);
      expect(await new BoundedClickAggregator(f.pool).aggregate([event])).toEqual({
        accepted: 0,
        duplicates: 1,
        orphaned: 0,
      });
      expect(
        (await f.pool.query('SELECT click_count::text AS n FROM links WHERE id=$1', [f.link])).rows,
      ).toEqual([{ n: '1' }]);
    }, 10_000);
    it('rolls back a real lock-timeout error without acknowledging and permits retry', async () => {
      const f = await fixture();
      const event = message(f.link);
      const blocker = await f.pool.connect();
      let acknowledged = false;
      try {
        await blocker.query('BEGIN');
        await blocker.query('SELECT id FROM links WHERE id=$1 FOR UPDATE', [f.link]);
        const worker = new BoundedClickAggregator(f.pool, {
          totalMs: 3000,
          checkoutMs: 1000,
          statementMs: 2000,
          lockMs: 100,
          idleTransactionMs: 2000,
        });
        await expect(
          worker.aggregate([event]).then(() => {
            acknowledged = true;
          }),
        ).rejects.toMatchObject({ code: '55P03' });
        expect(acknowledged).toBe(false);
        expect(
          (
            await f.pool.query(
              'SELECT count(*)::int AS n FROM click_event_dedup WHERE event_id=$1',
              [event.eventId],
            )
          ).rows,
        ).toEqual([{ n: 0 }]);
      } finally {
        await blocker.query('ROLLBACK');
        blocker.release();
      }
      expect(await new BoundedClickAggregator(f.pool).aggregate([event])).toEqual({
        accepted: 1,
        duplicates: 0,
        orphaned: 0,
      });
    }, 10_000);
    it('discards a real blocked transaction at the total deadline and safely retries the original event', async () => {
      const f = await fixture();
      const event = message(f.link);
      const blocker = await f.pool.connect();
      const releases: Array<Error | undefined> = [];
      const tracked = {
        connect: async () => {
          const client = await f.pool.connect();
          return {
            query: client.query.bind(client),
            release: (error?: Error) => {
              releases.push(error);
              client.release(error);
            },
          };
        },
      } as unknown as Pick<Pool, 'connect'>;
      let acknowledged = false;
      try {
        await blocker.query('BEGIN');
        await blocker.query('SELECT id FROM links WHERE id=$1 FOR UPDATE', [f.link]);
        const worker = new BoundedClickAggregator(tracked, {
          totalMs: 500,
          checkoutMs: 400,
          statementMs: 3000,
          lockMs: 3000,
          idleTransactionMs: 3000,
        });
        await expect(
          worker.aggregate([event]).then(() => {
            acknowledged = true;
          }),
        ).rejects.toMatchObject({ name: 'BatchDeadlineError' });
        expect(acknowledged).toBe(false);
        expect(releases).toHaveLength(1);
        expect(releases[0]).toMatchObject({ name: 'BatchDeadlineError' });
      } finally {
        await blocker.query('ROLLBACK');
        blocker.release();
      }
      expect(
        (await f.pool.query('SELECT click_count::text AS n FROM links WHERE id=$1', [f.link])).rows,
      ).toEqual([{ n: '0' }]);
      // The closed worker cannot issue COMMIT; its server-side statement
      // timeout also bounds the abandoned lock wait. A fresh transaction
      // either waits for its rollback or claims the unchanged token.
      expect(await new BoundedClickAggregator(f.pool).aggregate([event])).toEqual({
        accepted: 1,
        duplicates: 0,
        orphaned: 0,
      });
      expect(
        (await f.pool.query('SELECT click_count::text AS n FROM links WHERE id=$1', [f.link])).rows,
      ).toEqual([{ n: '1' }]);
    }, 10_000);
    it('accepts actual in-process producer messages including a retained www label', async () => {
      const f = await fixture();
      const emitted: ClickMessage[] = [];
      const service = new RedirectService({
        store: {
          lookup: async () => ({
            id: f.link,
            revision: '0',
            expires_at: null,
            disabled: false,
            destination: 'https://destination.example.invalid/',
          }),
        },
        producer: {
          enqueue: async (value) => {
            emitted.push(value);
          },
        },
      });
      for (const referrer of [
        'https://www.www.example.invalid/path?private=x',
        'https://www.example.invalid/',
        'http://192.0.2.9/private',
      ])
        await service.resolve('Example', '192.0.2.1', referrer);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(emitted.map((entry) => entry.referrerHost)).toEqual([
        'www.example.invalid',
        'example.invalid',
        '(direct)',
      ]);
      expect(await f.aggregator.aggregate(emitted)).toEqual({
        accepted: 3,
        duplicates: 0,
        orphaned: 0,
      });
      expect(
        (
          await f.pool.query(
            'SELECT referrer_host,count::text FROM referrer_totals WHERE link_id=$1 ORDER BY referrer_host',
            [f.link],
          )
        ).rows,
      ).toEqual([
        { referrer_host: '(direct)', count: '1' },
        { referrer_host: 'example.invalid', count: '1' },
        { referrer_host: 'www.example.invalid', count: '1' },
      ]);
    });
    it('groups repeated keys into one write per table on a real database', async () => {
      const f = await fixture();
      const statements: string[] = [];
      const tracked = {
        connect: async () => {
          const client = await f.pool.connect();
          return {
            query: (text: string, values?: unknown[]) => {
              statements.push(text);
              return client.query(text, values);
            },
            release: (error?: Error) => client.release(error),
          };
        },
      } as unknown as Pick<Pool, 'connect'>;
      const events = Array.from({ length: 25 }, () => message(f.link));
      events.push({ ...message(f.link), referrerHost: '(direct)' });
      expect(await new ClickAggregator(tracked).aggregate(events)).toEqual({
        accepted: 26,
        duplicates: 0,
        orphaned: 0,
      });
      expect(statements).toHaveLength(10);
      for (const table of [
        'click_buckets_daily',
        'referrer_buckets_daily',
        'country_buckets_daily',
        'referrer_totals',
        'country_totals',
      ])
        expect(statements.filter((sql) => sql.includes(`INSERT INTO ${table} `))).toHaveLength(1);
      expect(
        (await f.pool.query('SELECT click_count::text FROM links WHERE id=$1', [f.link])).rows[0]
          .click_count,
      ).toBe('26');
      expect(
        (
          await f.pool.query(
            "SELECT count::text FROM referrer_totals WHERE link_id=$1 AND referrer_host='(direct)'",
            [f.link],
          )
        ).rows[0].count,
      ).toBe('1');
    });
    it('concurrently handles opposite-order mixed links and duplicate tokens', async () => {
      const f = await fixture();
      const a = message(f.link),
        b = message(f.other),
        shared = message(f.link);
      const c = message(f.link),
        d = message(f.other);
      const results = await Promise.all([
        f.aggregator.aggregate([a, b, shared, a]),
        f.aggregator.aggregate([d, shared, c]),
      ]);
      expect(results.reduce((sum, item) => sum + item.accepted, 0)).toBe(5);
      expect(results.reduce((sum, item) => sum + item.duplicates, 0)).toBe(2);
      for (const [id, count] of [
        [f.link, '3'],
        [f.other, '2'],
      ]) {
        expect(
          (await f.pool.query('SELECT click_count::text FROM links WHERE id=$1', [id])).rows[0]
            .click_count,
        ).toBe(count);
        for (const table of [
          'click_buckets_daily',
          'referrer_buckets_daily',
          'country_buckets_daily',
          'referrer_totals',
          'country_totals',
        ])
          expect(
            (await f.pool.query(`SELECT count::text FROM ${table} WHERE link_id=$1`, [id])).rows[0]
              .count,
          ).toBe(count);
      }
    });
    it('atomically deduplicates concurrent and repeated events, handles deleted links, and stores aggregate data only', async () => {
      const f = await fixture(),
        first = message(f.link),
        second = message(f.link);
      const results = await Promise.all([
        f.aggregator.aggregate([first, second]),
        f.aggregator.aggregate([first, second]),
      ]);
      expect(results.reduce((sum, item) => sum + item.accepted, 0)).toBe(2);
      expect(results.reduce((sum, item) => sum + item.duplicates, 0)).toBe(2);
      expect(
        (await f.pool.query('SELECT click_count::text FROM links WHERE id=$1', [f.link])).rows[0]
          .click_count,
      ).toBe('2');
      for (const table of [
        'click_buckets_daily',
        'referrer_buckets_daily',
        'country_buckets_daily',
        'referrer_totals',
        'country_totals',
      ])
        expect(
          (await f.pool.query(`SELECT count::text FROM ${table} WHERE link_id=$1`, [f.link]))
            .rows[0].count,
        ).toBe('2');
      expect(
        (await f.pool.query('SELECT country_code FROM country_totals WHERE link_id=$1', [f.link]))
          .rows[0].country_code,
      ).toBe('ZZ');
      expect(
        (
          await f.pool.query(
            "SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='click_event_dedup' ORDER BY column_name",
          )
        ).rows.map((r) => r.column_name),
      ).toEqual(['created_at', 'event_id']);
      await f.pool.query('DELETE FROM links WHERE id=$1', [f.link]);
      const late = message(f.link);
      expect(await f.aggregator.aggregate([late])).toEqual({
        accepted: 0,
        duplicates: 0,
        orphaned: 1,
      });
      expect(await f.aggregator.aggregate([late])).toEqual({
        accepted: 0,
        duplicates: 1,
        orphaned: 0,
      });
      for (const table of [
        'click_buckets_daily',
        'referrer_buckets_daily',
        'country_buckets_daily',
        'referrer_totals',
        'country_totals',
      ])
        expect(
          (await f.pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE link_id=$1`, [f.link]))
            .rows[0].n,
        ).toBe(0);
      expect(
        (await f.pool.query("SELECT slug FROM slug_reservations WHERE slug='AggTarget'")).rows,
      ).toHaveLength(1);
    });
    it('rolls back the dedup claim and all increments when a later update fails', async () => {
      const f = await fixture(),
        first = message(f.link),
        failure = message(f.other);
      await f.pool.query('UPDATE links SET click_count=9223372036854775807 WHERE id=$1', [f.other]);
      await expect(f.aggregator.aggregate([first, failure])).rejects.toThrow();
      expect(
        (
          await f.pool.query(
            'SELECT count(*)::int AS n FROM click_event_dedup WHERE event_id=ANY($1::text[])',
            [[first.eventId, failure.eventId]],
          )
        ).rows[0].n,
      ).toBe(0);
      expect(
        (await f.pool.query('SELECT click_count::text FROM links WHERE id=$1', [f.link])).rows[0]
          .click_count,
      ).toBe('0');
      expect(
        (
          await f.pool.query(
            'SELECT count(*)::int AS n FROM click_buckets_daily WHERE link_id=$1',
            [f.link],
          )
        ).rows[0].n,
      ).toBe(0);
    });
    it('lets an already-started delete win over a delayed click without recreating aggregates', async () => {
      const f = await fixture();
      const client = await f.pool.connect();
      let transaction = false;
      try {
        await client.query('BEGIN');
        transaction = true;
        await client.query('DELETE FROM links WHERE id=$1', [f.link]);
        const event = message(f.link);
        const result = f.aggregator.aggregate([event]);
        await client.query('COMMIT');
        transaction = false;
        expect(await result).toEqual({ accepted: 0, duplicates: 0, orphaned: 1 });
        expect(
          (
            await f.pool.query(
              'SELECT count(*)::int AS n FROM click_buckets_daily WHERE link_id=$1',
              [f.link],
            )
          ).rows[0].n,
        ).toBe(0);
        expect(
          (
            await f.pool.query('SELECT event_id FROM click_event_dedup WHERE event_id=$1', [
              event.eventId,
            ])
          ).rows,
        ).toHaveLength(1);
      } finally {
        if (transaction) await client.query('ROLLBACK');
        client.release();
      }
    });
    it('enforces retention cutoffs while preserving all-time totals and slug tombstones', async () => {
      const f = await fixture(),
        now = new Date('2026-02-10T12:00:00Z');
      const old = { ...message(f.link), day: '2026-01-10' },
        boundary = { ...message(f.link), day: '2026-01-11' };
      await f.aggregator.aggregate([old, boundary]);
      await f.pool.query('UPDATE click_event_dedup SET created_at=$2 WHERE event_id=$1', [
        old.eventId,
        new Date('2026-02-03T11:59:59Z'),
      ]);
      await f.pool.query('UPDATE click_event_dedup SET created_at=$2 WHERE event_id=$1', [
        boundary.eventId,
        new Date('2026-02-03T12:00:00Z'),
      ]);
      for (const [key, expiry] of [
        ['expired', '2026-02-10T12:00:00Z'],
        ['future', '2026-02-10T12:00:01Z'],
      ])
        await f.pool.query(
          "INSERT INTO idempotency_records (principal,key,request_hash,state,created_at,expires_at) VALUES ('user:fixture',$1,'hash','completed',$2,$3)",
          [key, now, expiry],
        );
      const result = await new AnalyticsMaintenance(f.pool).run(now);
      expect(result).toMatchObject({ daily: 3, dedup: 1, idempotency: 1, reservations: '2' });
      for (const table of [
        'click_buckets_daily',
        'referrer_buckets_daily',
        'country_buckets_daily',
      ])
        expect(
          (await f.pool.query(`SELECT day::text FROM ${table} WHERE link_id=$1`, [f.link])).rows,
        ).toEqual([{ day: '2026-01-11' }]);
      for (const table of ['referrer_totals', 'country_totals'])
        expect(
          (await f.pool.query(`SELECT count::text FROM ${table} WHERE link_id=$1`, [f.link]))
            .rows[0].count,
        ).toBe('2');
      expect(
        (await f.pool.query('SELECT click_count::text FROM links WHERE id=$1', [f.link])).rows[0]
          .click_count,
      ).toBe('2');
      expect((await f.pool.query('SELECT event_id FROM click_event_dedup')).rows).toEqual([
        { event_id: boundary.eventId },
      ]);
      expect(
        (await f.pool.query("SELECT key FROM idempotency_records WHERE principal='user:fixture'"))
          .rows,
      ).toEqual([{ key: 'future' }]);
      expect(
        (await f.pool.query('SELECT count(*)::int AS n FROM slug_reservations')).rows[0].n,
      ).toBe(2);
    });
  });
}
