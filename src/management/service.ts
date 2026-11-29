import type { Pool } from 'pg';
import { isCanonicalUuid } from '../auth/api-keys.ts';
import { AppError } from '../platform/errors.ts';

const invalid = () => new AppError(400, 'VALIDATION_ERROR', 'Invalid link management request.');
type Row = {
  id: string;
  slug: string;
  destination_url: string;
  created_at: Date;
  expires_at: Date | null;
  disabled: boolean;
  cursor_time: string;
};
type Cursor = { time: string; id: string };
const projection = `id, slug, destination_url, created_at, expires_at,
  disabled_at IS NOT NULL AS disabled,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time`;

export class LinkManagement {
  private readonly pool: Pick<Pool, 'query'>;
  private readonly origin: string;
  constructor(pool: Pick<Pool, 'query'>, origin: string) {
    this.pool = pool;
    this.origin = origin;
  }
  private representation(row: Row) {
    return {
      id: row.id,
      slug: row.slug,
      shortUrl: `${this.origin}/${row.slug}`,
      destinationUrl: row.destination_url,
      createdAt: row.created_at.toISOString(),
      expiresAt: row.expires_at?.toISOString() ?? null,
      disabled: row.disabled,
    };
  }
  private async query<T extends import('pg').QueryResultRow>(sql: string, values: unknown[]) {
    try {
      return await this.pool.query<T>(sql, values);
    } catch {
      throw new AppError(503, 'INTERNAL', 'Link store unavailable.');
    }
  }
  private async missing(id: string): Promise<never> {
    const exists = await this.query('SELECT 1 FROM links WHERE id = $1', [id]);
    if (exists.rows.length) throw new AppError(403, 'FORBIDDEN', 'Link is not owned by this user.');
    throw new AppError(404, 'NOT_FOUND', 'Link not found.');
  }
  async list(userId: string, input: Record<string, unknown>) {
    if (Object.keys(input).some((key) => key !== 'cursor' && key !== 'pageSize')) throw invalid();
    const size = input.pageSize === undefined ? 50 : Number(input.pageSize);
    if (
      (input.pageSize !== undefined &&
        (typeof input.pageSize !== 'string' || !/^[1-9]\d*$/.test(input.pageSize))) ||
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > 100
    )
      throw invalid();
    let cursor: Cursor | null = null;
    if (input.cursor !== undefined) {
      if (
        typeof input.cursor !== 'string' ||
        input.cursor.length > 256 ||
        !/^[A-Za-z0-9_-]+$/.test(input.cursor)
      )
        throw invalid();
      try {
        const value: unknown = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
        const obj = value as Record<string, unknown>;
        if (
          Object.keys(obj).length !== 2 ||
          typeof obj.time !== 'string' ||
          !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(obj.time) ||
          obj.time.startsWith('0000-') ||
          !Number.isFinite(Date.parse(obj.time)) ||
          new Date(obj.time).toISOString().slice(0, 23) !== obj.time.slice(0, 23) ||
          typeof obj.id !== 'string' ||
          !isCanonicalUuid(obj.id)
        )
          throw invalid();
        cursor = { time: obj.time, id: obj.id };
      } catch {
        throw invalid();
      }
    }
    const rows = await this.query<Row>(
      `SELECT ${projection} FROM links WHERE user_id = $1
       AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid))
       ORDER BY created_at DESC, id DESC LIMIT $4`,
      [userId, cursor?.time ?? null, cursor?.id ?? null, size + 1],
    );
    const page = rows.rows.slice(0, size);
    const last = page.at(-1);
    return {
      links: page.map((row) => this.representation(row)),
      nextCursor:
        rows.rows.length > size && last
          ? Buffer.from(JSON.stringify({ time: last.cursor_time, id: last.id })).toString(
              'base64url',
            )
          : null,
    };
  }
  async get(id: string, userId: string) {
    const result = await this.query<Row>(
      `SELECT ${projection} FROM links WHERE id = $1 AND user_id = $2`,
      [id, userId],
    );
    const row = result.rows[0];
    if (!row) return this.missing(id);
    return this.representation(row);
  }
  async edit(id: string, userId: string, destination: string) {
    const result = await this.query<Row>(
      `UPDATE links SET destination_url = $3,
       updated_at = CASE WHEN destination_url IS DISTINCT FROM $3 THEN now() ELSE updated_at END,
       redirect_revision = redirect_revision + CASE WHEN destination_url IS DISTINCT FROM $3 THEN 1 ELSE 0 END
       WHERE id = $1 AND user_id = $2 RETURNING ${projection}`,
      [id, userId, destination],
    );
    if (!result.rows[0]) return this.missing(id);
    return this.representation(result.rows[0]);
  }
  async setDisabled(id: string, userId: string, disabled: boolean) {
    const result = await this.query(
      `UPDATE links SET disabled_at = CASE WHEN $3::boolean THEN COALESCE(disabled_at, now()) ELSE NULL END,
       updated_at = CASE WHEN (disabled_at IS NOT NULL) IS DISTINCT FROM $3::boolean THEN now() ELSE updated_at END,
       redirect_revision = redirect_revision + CASE WHEN (disabled_at IS NOT NULL) IS DISTINCT FROM $3::boolean THEN 1 ELSE 0 END
       WHERE id = $1 AND user_id = $2 RETURNING id`,
      [id, userId, disabled],
    );
    if (!result.rows.length) return this.missing(id);
  }
  async delete(id: string, userId: string) {
    const result = await this.query(
      'DELETE FROM links WHERE id = $1 AND user_id = $2 RETURNING id',
      [id, userId],
    );
    if (!result.rows.length) return this.missing(id);
  }
}
