import type { Pool, PoolClient } from 'pg';

export const LOCAL_MAINTENANCE_JOBS = [
  'aggregate-purge',
  'dedup-gc',
  'idempotency-gc',
  'tombstone-audit',
] as const;
export type LocalMaintenanceJob = (typeof LOCAL_MAINTENANCE_JOBS)[number];
export type MaintenanceResult = number | string;
export type ScheduledMaintenanceResult = MaintenanceResult | null;

/** Explicit local DB operations only; callers supply clock and invoke deliberately. */
export class AnalyticsMaintenance {
  private readonly pool: Pick<Pool, 'connect'>;
  private readonly fixtureSchema?: string;
  constructor(pool: Pick<Pool, 'connect'>, fixtureSchema?: string) {
    if (fixtureSchema !== undefined && !/^account_fixture_[a-f0-9]{32}$/.test(fixtureSchema))
      throw new Error('Invalid maintenance schema.');
    this.pool = pool;
    this.fixtureSchema = fixtureSchema;
  }
  private async transaction<T>(
    now: Date,
    operation: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    if (!(now instanceof Date) || !Number.isFinite(now.getTime()))
      throw new Error('Invalid maintenance time.');
    const client = await this.pool.connect();
    let discard: Error | undefined;
    try {
      await client.query('BEGIN');
      const result = await operation(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        discard = new Error('Rollback failed.');
      }
      throw error;
    } finally {
      client.release(discard);
    }
  }
  private async execute(
    client: PoolClient,
    job: LocalMaintenanceJob,
    now: Date,
    schema?: string,
  ): Promise<MaintenanceResult> {
    const relation = (name: string) => (schema ? `"${schema}"."${name}"` : name);
    switch (job) {
      case 'aggregate-purge': {
        let daily = 0;
        for (const table of [
          'click_buckets_daily',
          'referrer_buckets_daily',
          'country_buckets_daily',
        ]) {
          const result = await client.query(
            `DELETE FROM ${relation(table)} WHERE day < ($1::date - 30)`,
            [now.toISOString().slice(0, 10)],
          );
          daily += result.rowCount ?? 0;
        }
        return daily;
      }
      case 'dedup-gc': {
        const result = await client.query(
          `DELETE FROM ${relation('click_event_dedup')} WHERE created_at < $1::timestamptz - INTERVAL '7 days'`,
          [now],
        );
        return result.rowCount ?? 0;
      }
      case 'idempotency-gc': {
        const result = await client.query(
          `DELETE FROM ${relation('idempotency_records')} WHERE expires_at <= $1`,
          [now],
        );
        return result.rowCount ?? 0;
      }
      case 'tombstone-audit': {
        const result = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM ${relation('slug_reservations')}`,
        );
        return result.rows[0]!.count;
      }
    }
  }
  async runJob(job: LocalMaintenanceJob, now: Date): Promise<ScheduledMaintenanceResult> {
    if (!(LOCAL_MAINTENANCE_JOBS as readonly string[]).includes(job))
      throw new Error('Unknown maintenance job.');
    const schema = this.fixtureSchema;
    if (!schema) throw new Error('Scheduled maintenance requires a fixture schema.');
    return this.transaction(now, async (client) => {
      const target = await client.query<{ selected: string | null; count: number }>(
        `SELECT current_schema() AS selected,
           (SELECT count(*)::int FROM pg_catalog.pg_class c
            JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname=$1 AND c.relkind IN ('r','p') AND c.relpersistence='p'
              AND c.relname=ANY($2::text[])) AS count`,
        [
          schema,
          [
            'click_buckets_daily',
            'referrer_buckets_daily',
            'country_buckets_daily',
            'click_event_dedup',
            'idempotency_records',
            'slug_reservations',
          ],
        ],
      );
      if (target.rows[0]?.selected !== schema || target.rows[0]?.count !== 6)
        throw new Error('Incomplete maintenance fixture schema.');
      const lock = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_xact_lock($1::integer,$2::integer) AS acquired',
        [143145676, 14],
      );
      if (!lock.rows[0]?.acquired) throw new Error('Maintenance already running.');
      await client.query(`CREATE TABLE IF NOT EXISTS "${schema}"."local_maintenance_completion" (
        job text NOT NULL, day date NOT NULL, PRIMARY KEY (job, day)
      )`);
      const claim = await client.query(
        `INSERT INTO "${schema}"."local_maintenance_completion" (job,day)
         VALUES ($1,$2::date) ON CONFLICT DO NOTHING RETURNING job`,
        [job, now.toISOString().slice(0, 10)],
      );
      if (!claim.rowCount) return null;
      return this.execute(client, job, now, schema);
    });
  }
  async run(
    now: Date,
  ): Promise<{ daily: number; dedup: number; idempotency: number; reservations: string }> {
    return this.transaction(now, async (client) => ({
      daily: (await this.execute(client, 'aggregate-purge', now)) as number,
      dedup: (await this.execute(client, 'dedup-gc', now)) as number,
      idempotency: (await this.execute(client, 'idempotency-gc', now)) as number,
      reservations: (await this.execute(client, 'tombstone-audit', now)) as string,
    }));
  }
}
