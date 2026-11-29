import type { Pool, PoolClient } from 'pg';

export const LOCAL_MAINTENANCE_JOBS = [
  'aggregate-purge',
  'dedup-gc',
  'idempotency-gc',
  'tombstone-audit',
] as const;
export type LocalMaintenanceJob = (typeof LOCAL_MAINTENANCE_JOBS)[number];
export type MaintenanceResult = number | string;

/** Explicit local DB operations only; callers supply clock and invoke deliberately. */
export class AnalyticsMaintenance {
  private readonly pool: Pick<Pool, 'connect'>;
  constructor(pool: Pick<Pool, 'connect'>) {
    this.pool = pool;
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
  ): Promise<MaintenanceResult> {
    switch (job) {
      case 'aggregate-purge': {
        let daily = 0;
        for (const table of [
          'click_buckets_daily',
          'referrer_buckets_daily',
          'country_buckets_daily',
        ]) {
          const result = await client.query(`DELETE FROM ${table} WHERE day < ($1::date - 30)`, [
            now.toISOString().slice(0, 10),
          ]);
          daily += result.rowCount ?? 0;
        }
        return daily;
      }
      case 'dedup-gc': {
        const result = await client.query(
          "DELETE FROM click_event_dedup WHERE created_at < $1::timestamptz - INTERVAL '7 days'",
          [now],
        );
        return result.rowCount ?? 0;
      }
      case 'idempotency-gc': {
        const result = await client.query(
          'DELETE FROM idempotency_records WHERE expires_at <= $1',
          [now],
        );
        return result.rowCount ?? 0;
      }
      case 'tombstone-audit': {
        const result = await client.query<{ count: string }>(
          'SELECT count(*)::text AS count FROM slug_reservations',
        );
        return result.rows[0]!.count;
      }
    }
  }
  async runJob(job: LocalMaintenanceJob, now: Date): Promise<MaintenanceResult> {
    if (!(LOCAL_MAINTENANCE_JOBS as readonly string[]).includes(job))
      throw new Error('Unknown maintenance job.');
    return this.transaction(now, async (client) => {
      const lock = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_xact_lock($1::integer,$2::integer) AS acquired',
        [143145676, 14],
      );
      if (!lock.rows[0]?.acquired) throw new Error('Maintenance already running.');
      return this.execute(client, job, now);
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
