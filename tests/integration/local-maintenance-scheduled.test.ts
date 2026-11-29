import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClickAggregator } from '../../src/analytics/aggregate.ts';
import {
  createFixtureMaintenance,
  type DisposableMaintenanceTarget,
} from '../../src/analytics/local-maintenance-fixture.ts';
import {
  AnalyticsMaintenance,
  type LocalMaintenanceJob,
  type MaintenanceResult,
} from '../../src/analytics/maintenance.ts';
import { ulid } from '../../src/platform/ulid.ts';

const suite = process.env.TEST_SCHEDULE_PG_ID ? describe : describe.skip;
const schema = `account_fixture_${randomUUID().replaceAll('-', '')}`;

suite('guarded scheduled maintenance against disposable PostgreSQL', () => {
  let admin: Pool;
  let pool: Pool;
  let fixture: NonNullable<ReturnType<typeof createFixtureMaintenance>>;
  let target: DisposableMaintenanceTarget;
  let schemaReady = false;
  let now = new Date('2026-03-08T02:59:00Z');
  let scheduled: (() => void) | undefined;
  const reports: Array<[LocalMaintenanceJob, MaintenanceResult]> = [];
  let notify: (() => void) | undefined;
  const failures: unknown[] = [];
  beforeAll(async () => {
    target = {
      containerId: process.env.TEST_SCHEDULE_PG_ID!,
      owner: process.env.TEST_SCHEDULE_PG_OWNER!,
      databaseUrl: process.env.TEST_ACCOUNT_DATABASE_URL!,
      schema,
    };
    // This verifies same-runner daemon, image, owner, loopback port and schema
    // before the first pool or migration can connect.
    fixture = createFixtureMaintenance({
      enabled: true,
      target,
      clock: () => now,
      timers: {
        set: (fn) => {
          scheduled = fn;
          return fn;
        },
        clear: () => {
          scheduled = undefined;
        },
      },
      report: (job, result) => {
        reports.push([job, result]);
        notify?.();
      },
      onError: (error) => {
        failures.push(error);
        notify?.();
      },
    })!;
    admin = new Pool({ connectionString: target.databaseUrl, max: 1 });
    await runner({
      databaseUrl: {
        connectionString: target.databaseUrl,
        options: `-c search_path=${schema},public`,
      },
      dir: 'migrations',
      direction: 'up',
      noLock: true,
      schema,
      createSchema: true,
      migrationsSchema: schema,
      migrationsTable: 'pgmigrations',
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    schemaReady = true;
    pool = new Pool({
      connectionString: target.databaseUrl,
      max: 2,
      options: `-c search_path=${schema},public -c TimeZone=America/New_York`,
    });
  }, 30_000);
  afterAll(async () => {
    await fixture?.close();
    await pool?.end();
    if (admin) {
      try {
        if (schemaReady) await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await admin.end();
      }
    }
  });
  it('automatically dispatches each UTC job with exact cutoffs and unchanged all-time/control data', async () => {
    const owner = randomUUID(),
      link = randomUUID(),
      control = randomUUID();
    await pool.query('INSERT INTO users(id,email) VALUES($1,$2)', [
      owner,
      `${owner}@example.invalid`,
    ]);
    for (const [id, slug] of [
      [link, 'ScheduleTarget'],
      [control, 'ScheduleControl'],
    ]) {
      await pool.query('INSERT INTO slug_reservations(slug) VALUES($1)', [slug]);
      await pool.query('INSERT INTO links(id,user_id,slug,destination_url) VALUES($1,$2,$3,$4)', [
        id,
        owner,
        slug,
        'https://example.invalid/',
      ]);
    }
    const old = ulid(),
      boundary = ulid();
    await new ClickAggregator(pool).aggregate([
      {
        eventId: old,
        linkId: link,
        day: '2026-02-05',
        referrerHost: '(direct)',
        countryCode: 'ZZ',
      },
      {
        eventId: boundary,
        linkId: link,
        day: '2026-02-06',
        referrerHost: '(direct)',
        countryCode: 'ZZ',
      },
      {
        eventId: ulid(),
        linkId: control,
        day: '2026-03-08',
        referrerHost: '(direct)',
        countryCode: 'ZZ',
      },
    ]);
    await pool.query(
      "UPDATE click_event_dedup SET created_at='2026-03-01T02:59:59Z' WHERE event_id=$1",
      [old],
    );
    await pool.query(
      "UPDATE click_event_dedup SET created_at='2026-03-01T03:00:00Z' WHERE event_id=$1",
      [boundary],
    );
    for (const [key, expiry] of [
      ['expired', '2026-03-08T03:00:00Z'],
      ['future', '2026-03-08T03:00:01Z'],
    ])
      await pool.query(
        "INSERT INTO idempotency_records(principal,key,request_hash,state,created_at,expires_at) VALUES ('user:schedule',$1,'hash','completed','2026-03-01T00:00:00Z',$2)",
        [key, expiry],
      );
    expect(fixture.scheduler.start()).toBe(false);
    expect(scheduled).toBeUndefined();
    expect(fixture.scheduler.start(true)).toBe(true);
    now = new Date('2026-03-08T03:00:00Z');
    const first = new Promise<void>((resolve) => {
      notify = () => {
        if (reports.length === 3 || failures.length) resolve();
      };
    });
    scheduled!();
    await first;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(failures).toEqual([]);
    expect(reports).toEqual([
      ['aggregate-purge', 3],
      ['dedup-gc', 1],
      ['idempotency-gc', 1],
    ]);
    await fixture.scheduler.tick();
    expect(reports).toHaveLength(3);
    now = new Date('2026-03-08T04:00:00Z');
    const second = new Promise<void>((resolve) => {
      notify = () => {
        if (reports.length === 4 || failures.length) resolve();
      };
    });
    scheduled!();
    await second;
    expect(failures).toEqual([]);
    expect(reports[3]).toEqual(['tombstone-audit', '2']);
    fixture.scheduler.stop();
    for (const table of ['click_buckets_daily', 'referrer_buckets_daily', 'country_buckets_daily'])
      expect(
        (await pool.query(`SELECT day::text FROM ${table} WHERE link_id=$1`, [link])).rows,
      ).toEqual([{ day: '2026-02-06' }]);
    expect(
      (
        await pool.query('SELECT event_id FROM click_event_dedup WHERE event_id=ANY($1::text[])', [
          [old, boundary],
        ])
      ).rows,
    ).toEqual([{ event_id: boundary }]);
    expect(
      (await pool.query("SELECT key FROM idempotency_records WHERE principal='user:schedule'"))
        .rows,
    ).toEqual([{ key: 'future' }]);
    expect(
      (await pool.query('SELECT click_count::text FROM links WHERE id=$1', [link])).rows,
    ).toEqual([{ click_count: '2' }]);
    expect(
      (await pool.query('SELECT click_count::text FROM links WHERE id=$1', [control])).rows,
    ).toEqual([{ click_count: '1' }]);
    for (const table of ['referrer_totals', 'country_totals'])
      expect(
        (await pool.query(`SELECT count::text FROM ${table} WHERE link_id=$1`, [link])).rows,
      ).toEqual([{ count: '2' }]);
    expect((await pool.query('SELECT count(*)::int AS n FROM slug_reservations')).rows).toEqual([
      { n: 2 },
    ]);
    const repeated: unknown[] = [];
    const restarted = createFixtureMaintenance({
      enabled: true,
      target,
      clock: () => now,
      report: (job, result) => repeated.push([job, result]),
      onError: () => {},
    })!;
    try {
      await restarted.scheduler.tick();
      expect(repeated).toEqual([]);
      expect(
        (await pool.query('SELECT count(*)::int AS n FROM local_maintenance_completion')).rows,
      ).toEqual([{ n: 4 }]);
    } finally {
      await restarted.close();
    }
    // A second local instance holding the database-wide job lock prevents
    // overlap, exposes the failure, and permits safe retry after release.
    const held = await pool.connect();
    now = new Date('2026-03-09T04:00:00Z');
    try {
      await held.query('BEGIN');
      await held.query('SELECT pg_advisory_xact_lock($1::integer,$2::integer)', [143145676, 14]);
      await expect(fixture.scheduler.tick()).rejects.toThrow('Scheduled maintenance failed.');
      expect(reports).toHaveLength(4);
      expect((await pool.query('SELECT count(*)::int AS n FROM slug_reservations')).rows).toEqual([
        { n: 2 },
      ]);
    } finally {
      await held.query('ROLLBACK');
      held.release();
    }
    // Ordinary disposable-DB failure after the daily claim has been inserted:
    // the transaction must roll the claim back, allowing only that job to retry.
    await pool.query(`CREATE FUNCTION "${schema}".fixture_reject_delete() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic maintenance failure'; END $$`);
    await pool.query(
      'CREATE TRIGGER fixture_reject_delete BEFORE DELETE ON idempotency_records FOR EACH ROW EXECUTE FUNCTION fixture_reject_delete()',
    );
    try {
      await expect(fixture.scheduler.tick()).rejects.toThrow('Scheduled maintenance failed.');
      expect(
        (
          await pool.query(
            "SELECT job FROM local_maintenance_completion WHERE day='2026-03-09' ORDER BY job",
          )
        ).rows,
      ).toEqual([{ job: 'aggregate-purge' }, { job: 'dedup-gc' }, { job: 'tombstone-audit' }]);
    } finally {
      await pool.query('DROP TRIGGER fixture_reject_delete ON idempotency_records');
      await pool.query(`DROP FUNCTION "${schema}".fixture_reject_delete()`);
    }
    await fixture.scheduler.tick();
    expect(reports).toHaveLength(8);
    expect(
      (await pool.query('SELECT click_count::text FROM links WHERE id=$1', [link])).rows,
    ).toEqual([{ click_count: '2' }]);
  }, 30_000);
  it('rejects missing and incomplete fixture schemas without touching a separate control schema', async () => {
    const partial = `account_fixture_${randomUUID().replaceAll('-', '')}`;
    const absent = `account_fixture_${randomUUID().replaceAll('-', '')}`;
    const control = `account_fixture_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA "${partial}"`);
    await admin.query(`CREATE SCHEMA "${control}"`);
    await admin.query(`CREATE TABLE "${control}".click_buckets_daily (sentinel text NOT NULL)`);
    await admin.query(`INSERT INTO "${control}".click_buckets_daily VALUES ('retained')`);
    await admin.query(
      `CREATE TABLE "${control}".idempotency_records (sentinel text NOT NULL, expires_at timestamptz NOT NULL)`,
    );
    await admin.query(
      `INSERT INTO "${control}".idempotency_records VALUES ('retained', '2020-01-01T00:00:00Z')`,
    );
    try {
      const fallback = new Pool({
        connectionString: target.databaseUrl,
        max: 1,
        options: `-c search_path=${partial},${control} -c TimeZone=UTC`,
      });
      try {
        await expect(
          new AnalyticsMaintenance(fallback, partial).runJob(
            'idempotency-gc',
            new Date('2026-03-08T04:00:00Z'),
          ),
        ).rejects.toThrow('Incomplete maintenance fixture schema.');
      } finally {
        await fallback.end();
      }
      expect(
        (await admin.query(`SELECT sentinel FROM "${control}".idempotency_records`)).rows,
      ).toEqual([{ sentinel: 'retained' }]);
      for (const candidate of [partial, absent]) {
        const scheduled = createFixtureMaintenance({
          enabled: true,
          target: { ...target, schema: candidate },
          clock: () => new Date('2026-03-08T04:00:00Z'),
          report: () => {},
          onError: () => {},
        })!;
        try {
          await expect(scheduled.scheduler.tick()).rejects.toThrow('Scheduled maintenance failed.');
        } finally {
          await scheduled.close();
        }
        expect(
          (await admin.query(`SELECT sentinel FROM "${control}".click_buckets_daily`)).rows,
        ).toEqual([{ sentinel: 'retained' }]);
      }
      expect(
        (
          await admin.query(
            'SELECT count(*)::int AS n FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=$2',
            [partial, 'local_maintenance_completion'],
          )
        ).rows,
      ).toEqual([{ n: 0 }]);
    } finally {
      await admin.query(`DROP SCHEMA "${partial}" CASCADE`);
      await admin.query(`DROP SCHEMA "${control}" CASCADE`);
    }
  }, 30_000);
});
