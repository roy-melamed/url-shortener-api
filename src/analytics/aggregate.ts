import { isIP } from 'node:net';
import type { Pool } from 'pg';
import { isCanonicalUuid } from '../auth/api-keys.ts';
import type { ClickMessage } from '../redirect/service.ts';

/** Only the privacy-safe producer contract is accepted; no payload is persisted. */
function validate(message: ClickMessage): void {
  if (
    !message ||
    typeof message !== 'object' ||
    Object.keys(message).sort().join(',') !== 'countryCode,day,eventId,linkId,referrerHost' ||
    typeof message.eventId !== 'string' ||
    !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(message.eventId) ||
    !isCanonicalUuid(message.linkId) ||
    typeof message.day !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(message.day) ||
    !Number.isFinite(Date.parse(`${message.day}T00:00:00Z`)) ||
    new Date(`${message.day}T00:00:00Z`).toISOString().slice(0, 10) !== message.day ||
    message.day.startsWith('0000-') ||
    typeof message.countryCode !== 'string' ||
    !/^[A-Z]{2}$/.test(message.countryCode) ||
    typeof message.referrerHost !== 'string' ||
    (message.referrerHost !== '(direct)' &&
      (message.referrerHost.length > 253 ||
        isIP(message.referrerHost) !== 0 ||
        !message.referrerHost
          .split('.')
          .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))))
  )
    throw new Error('Invalid click message.');
}

/** DB-only consumer seam. Transport ACK/retry and scheduling are intentionally absent. */
export class ClickAggregator {
  private readonly pool: Pick<Pool, 'connect'>;
  constructor(pool: Pick<Pool, 'connect'>) {
    this.pool = pool;
  }
  async aggregate(
    messages: readonly ClickMessage[],
  ): Promise<{ accepted: number; duplicates: number; orphaned: number }> {
    if (!Array.isArray(messages) || messages.length > 100) throw new Error('Invalid click batch.');
    for (const message of messages) validate(message);
    const client = await this.pool.connect();
    let discard: Error | undefined;
    try {
      await client.query('BEGIN');
      let accepted = 0,
        duplicates = 0,
        orphaned = 0;
      for (const message of messages) {
        const claimed = await client.query(
          'INSERT INTO click_event_dedup (event_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING event_id',
          [message.eventId],
        );
        if (!claimed.rowCount) {
          duplicates++;
          continue;
        }
        // Lock serializes with link deletion: deletion either wins before this
        // read or waits and cascades these rows after this transaction commits.
        const link = await client.query('SELECT id FROM links WHERE id=$1 FOR UPDATE', [
          message.linkId,
        ]);
        if (!link.rowCount) {
          orphaned++;
          continue;
        }
        const { linkId, day, referrerHost, countryCode } = message;
        await client.query('UPDATE links SET click_count=click_count+1 WHERE id=$1', [linkId]);
        await client.query(
          'INSERT INTO click_buckets_daily (link_id,day,count) VALUES ($1,$2,1) ON CONFLICT (link_id,day) DO UPDATE SET count=click_buckets_daily.count+1',
          [linkId, day],
        );
        await client.query(
          'INSERT INTO referrer_buckets_daily (link_id,day,referrer_host,count) VALUES ($1,$2,$3,1) ON CONFLICT (link_id,day,referrer_host) DO UPDATE SET count=referrer_buckets_daily.count+1',
          [linkId, day, referrerHost],
        );
        await client.query(
          'INSERT INTO country_buckets_daily (link_id,day,country_code,count) VALUES ($1,$2,$3,1) ON CONFLICT (link_id,day,country_code) DO UPDATE SET count=country_buckets_daily.count+1',
          [linkId, day, countryCode],
        );
        await client.query(
          'INSERT INTO referrer_totals (link_id,referrer_host,count) VALUES ($1,$2,1) ON CONFLICT (link_id,referrer_host) DO UPDATE SET count=referrer_totals.count+1',
          [linkId, referrerHost],
        );
        await client.query(
          'INSERT INTO country_totals (link_id,country_code,count) VALUES ($1,$2,1) ON CONFLICT (link_id,country_code) DO UPDATE SET count=country_totals.count+1',
          [linkId, countryCode],
        );
        accepted++;
      }
      await client.query('COMMIT');
      return { accepted, duplicates, orphaned };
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
