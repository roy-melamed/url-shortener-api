import type { Pool } from 'pg';
import { isCanonicalUuid } from '../auth/api-keys.ts';
import type { ClickMessage } from '../redirect/service.ts';
import { canonicalReferrerHost } from '../redirect/referrer.ts';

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
      canonicalReferrerHost(`http://${message.referrerHost}/`) !== message.referrerHost)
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
      // Deduplicate within the batch before stable ordered claims. Overlapping
      // batches acquire token locks, then link locks, in identical order.
      const unique = new Map<string, ClickMessage>();
      for (const message of messages)
        if (!unique.has(message.eventId)) unique.set(message.eventId, message);
      const ids = [...unique.keys()].sort();
      const claimed = await client.query<{ event_id: string }>(
        `INSERT INTO click_event_dedup (event_id)
         SELECT event_id FROM unnest($1::text[]) AS event_id ORDER BY event_id
         ON CONFLICT DO NOTHING RETURNING event_id`,
        [ids],
      );
      const newMessages = claimed.rows.map((row) => unique.get(row.event_id)!);
      // This lock order also serializes with link deletion; a deleted link
      // remains claimed but cannot gain new aggregate rows.
      const linkIds = [...new Set(newMessages.map((message) => message.linkId))].sort();
      const locked = await client.query<{ id: string }>(
        'SELECT id FROM links WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
        [linkIds],
      );
      const present = new Set(locked.rows.map((row) => row.id));
      const valid = newMessages.filter((message) => present.has(message.linkId));
      const accepted = valid.length;
      const duplicates = messages.length - newMessages.length;
      const orphaned = newMessages.length - accepted;
      if (valid.length) {
        const payload = JSON.stringify(
          valid.map((message) => ({
            link_id: message.linkId,
            day: message.day,
            referrer_host: message.referrerHost,
            country_code: message.countryCode,
          })),
        );
        const source = `jsonb_to_recordset($1::jsonb)
          AS e(link_id uuid, day date, referrer_host text, country_code text)`;
        await client.query(
          `UPDATE links SET click_count=links.click_count+g.n
           FROM (SELECT link_id,count(*) AS n FROM ${source} GROUP BY link_id) g
           WHERE links.id=g.link_id`,
          [payload],
        );
        await client.query(
          `INSERT INTO click_buckets_daily (link_id,day,count)
           SELECT link_id,day,count(*) FROM ${source} GROUP BY link_id,day ORDER BY link_id,day
           ON CONFLICT (link_id,day) DO UPDATE SET count=click_buckets_daily.count+EXCLUDED.count`,
          [payload],
        );
        await client.query(
          `INSERT INTO referrer_buckets_daily (link_id,day,referrer_host,count)
           SELECT link_id,day,referrer_host,count(*) FROM ${source} GROUP BY link_id,day,referrer_host ORDER BY link_id,day,referrer_host
           ON CONFLICT (link_id,day,referrer_host) DO UPDATE SET count=referrer_buckets_daily.count+EXCLUDED.count`,
          [payload],
        );
        await client.query(
          `INSERT INTO country_buckets_daily (link_id,day,country_code,count)
           SELECT link_id,day,country_code,count(*) FROM ${source} GROUP BY link_id,day,country_code ORDER BY link_id,day,country_code
           ON CONFLICT (link_id,day,country_code) DO UPDATE SET count=country_buckets_daily.count+EXCLUDED.count`,
          [payload],
        );
        await client.query(
          `INSERT INTO referrer_totals (link_id,referrer_host,count)
           SELECT link_id,referrer_host,count(*) FROM ${source} GROUP BY link_id,referrer_host ORDER BY link_id,referrer_host
           ON CONFLICT (link_id,referrer_host) DO UPDATE SET count=referrer_totals.count+EXCLUDED.count`,
          [payload],
        );
        await client.query(
          `INSERT INTO country_totals (link_id,country_code,count)
           SELECT link_id,country_code,count(*) FROM ${source} GROUP BY link_id,country_code ORDER BY link_id,country_code
           ON CONFLICT (link_id,country_code) DO UPDATE SET count=country_totals.count+EXCLUDED.count`,
          [payload],
        );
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
