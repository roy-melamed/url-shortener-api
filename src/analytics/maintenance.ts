import type { Pool } from 'pg';

/** Explicit local DB operations only; callers supply clock and invoke deliberately. */
export class AnalyticsMaintenance {
  private readonly pool: Pick<Pool, 'connect'>;
  constructor(pool: Pick<Pool, 'connect'>) {
    this.pool = pool;
  }
  async run(
    now: Date,
  ): Promise<{ daily: number; dedup: number; idempotency: number; reservations: string }> {
    if (!(now instanceof Date) || !Number.isFinite(now.getTime()))
      throw new Error('Invalid maintenance time.');
    const client = await this.pool.connect();
    let discard: Error | undefined;
    try {
      await client.query('BEGIN');
      const day = now.toISOString().slice(0, 10);
      let daily = 0;
      for (const table of [
        'click_buckets_daily',
        'referrer_buckets_daily',
        'country_buckets_daily',
      ]) {
        const result = await client.query(`DELETE FROM ${table} WHERE day < ($1::date - 30)`, [
          day,
        ]);
        daily += result.rowCount ?? 0;
      }
      const dedup = await client.query(
        "DELETE FROM click_event_dedup WHERE created_at < $1::timestamptz - INTERVAL '7 days'",
        [now],
      );
      const idempotency = await client.query(
        'DELETE FROM idempotency_records WHERE expires_at <= $1',
        [now],
      );
      const reservations = await client.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM slug_reservations',
      );
      await client.query('COMMIT');
      return {
        daily,
        dedup: dedup.rowCount ?? 0,
        idempotency: idempotency.rowCount ?? 0,
        reservations: reservations.rows[0]!.count,
      };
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
}
