import type { Pool } from 'pg';
import { AppError } from '../platform/errors.ts';
import { isCanonicalReferrerHost } from '../redirect/referrer.ts';

export interface AnalyticsResponse {
  totalClicks: string;
  referrerBreakdown: Array<{ referrerHost: string; count: string }>;
  countryBreakdown: Array<{ country: string | null; label: string; count: string }>;
}
export type AnalyticsRange = { from: string; to: string } | null;
interface AnalyticsQueryRow {
  present: boolean;
  owned: boolean;
  totalClicks: string | null;
  referrerBreakdown: AnalyticsResponse['referrerBreakdown'] | null;
  countryBreakdown: AnalyticsResponse['countryBreakdown'] | null;
}
const invalid = () => new AppError(400, 'VALIDATION_ERROR', 'Invalid analytics request.');

/** Strict UTC dates; arithmetic uses epoch-day differences, never local timezone. */
export function parseAnalyticsRange(query: Record<string, unknown>): AnalyticsRange {
  if (Object.keys(query).some((key) => key !== 'from' && key !== 'to')) throw invalid();
  if (query.from === undefined && query.to === undefined) return null;
  const date = (value: unknown): number => {
    if (
      typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      value.startsWith('0000-')
    )
      throw invalid();
    const timestamp = Date.parse(`${value}T00:00:00.000Z`);
    if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== value)
      throw invalid();
    return timestamp;
  };
  const start = date(query.from),
    end = date(query.to);
  const days = (end - start) / 86_400_000;
  if (!Number.isInteger(days) || days < 1 || days > 30) throw invalid();
  return { from: query.from as string, to: query.to as string };
}

export class AnalyticsRead {
  private readonly pool: Pick<Pool, 'query'>;
  constructor(pool: Pick<Pool, 'query'>) {
    this.pool = pool;
  }
  async get(id: string, userId: string, range: AnalyticsRange): Promise<AnalyticsResponse> {
    const refTable = range ? 'referrer_buckets_daily' : 'referrer_totals';
    const countryTable = range ? 'country_buckets_daily' : 'country_totals';
    const filter = range ? ' AND day >= $3::date AND day < $4::date' : '';
    try {
      const result = await this.pool.query<AnalyticsQueryRow>(
        `WITH owned AS (
          SELECT id, click_count::text AS total FROM links WHERE id=$1 AND user_id=$2
        ), refs AS (
          SELECT referrer_host, sum(count)::text AS count FROM ${refTable}
          WHERE link_id=(SELECT id FROM owned)${filter} GROUP BY referrer_host
        ), countries AS (
          SELECT country_code::text AS code, sum(count)::text AS count FROM ${countryTable}
          WHERE link_id=(SELECT id FROM owned)${filter} GROUP BY country_code
        )
        SELECT EXISTS(SELECT 1 FROM links WHERE id=$1) AS present,
          (owned.id IS NOT NULL) AS owned, owned.total AS "totalClicks",
          CASE WHEN owned.id IS NOT NULL THEN
          COALESCE((SELECT jsonb_agg(jsonb_build_object('referrerHost',referrer_host,'count',count)
            ORDER BY referrer_host COLLATE "C") FROM refs),'[]'::jsonb) END AS "referrerBreakdown",
          CASE WHEN owned.id IS NOT NULL THEN
          COALESCE((SELECT jsonb_agg(jsonb_build_object(
            'country',CASE WHEN code='ZZ' THEN NULL ELSE code END,
            'label',CASE WHEN code='ZZ' THEN 'unknown' ELSE code END,'count',count)
            ORDER BY (code='ZZ'),code COLLATE "C") FROM countries),'[]'::jsonb) END AS "countryBreakdown"
        FROM (VALUES (1)) AS anchor(n) LEFT JOIN owned ON true`,
        range ? [id, userId, range.from, range.to] : [id, userId],
      );
      const row = result.rows[0];
      if (!row || typeof row.present !== 'boolean' || typeof row.owned !== 'boolean')
        throw new Error('Invalid analytics status.');
      if (row.owned) {
        const decimal = (value: unknown) =>
          typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value);
        if (
          !decimal(row.totalClicks) ||
          !Array.isArray(row.referrerBreakdown) ||
          !Array.isArray(row.countryBreakdown) ||
          !row.referrerBreakdown.every(
            (item) => isCanonicalReferrerHost(item.referrerHost) && decimal(item.count),
          ) ||
          !row.countryBreakdown.every(
            (item) =>
              decimal(item.count) &&
              (item.country === null
                ? item.label === 'unknown'
                : /^[A-Z]{2}$/.test(item.country) &&
                  item.country !== 'ZZ' &&
                  item.label === item.country),
          )
        )
          throw new Error('Invalid stored analytics.');
        return {
          totalClicks: row.totalClicks!,
          referrerBreakdown: row.referrerBreakdown!,
          countryBreakdown: row.countryBreakdown!,
        };
      }
      if (row.present) throw new AppError(403, 'FORBIDDEN', 'Link is not owned by this user.');
      throw new AppError(404, 'NOT_FOUND', 'Link not found.');
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(503, 'INTERNAL', 'Analytics store unavailable.');
    }
  }
}
