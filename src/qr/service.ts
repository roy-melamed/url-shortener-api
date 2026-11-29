import QRCode from 'qrcode';
import type { Pool } from 'pg';
import { AppError } from '../platform/errors.ts';

export interface QrLinkStore {
  findOwned(id: string, userId: string): Promise<string | null>;
  exists(id: string): Promise<boolean>;
}

export class PostgresQrLinkStore implements QrLinkStore {
  private readonly pool: Pick<Pool, 'query'>;
  constructor(pool: Pick<Pool, 'query'>) {
    this.pool = pool;
  }
  async findOwned(id: string, userId: string): Promise<string | null> {
    const result = await this.pool.query<{ slug: string }>(
      'SELECT slug FROM links WHERE id = $1 AND user_id = $2',
      [id, userId],
    );
    return result.rows[0]?.slug ?? null;
  }
  async exists(id: string): Promise<boolean> {
    const result = await this.pool.query('SELECT 1 FROM links WHERE id = $1', [id]);
    return result.rows.length > 0;
  }
}

export class QrService {
  private readonly store: QrLinkStore;
  private readonly publicBaseUrl: string;
  constructor(store: QrLinkStore, publicBaseUrl: string) {
    this.store = store;
    this.publicBaseUrl = publicBaseUrl;
  }

  async generate(id: string, userId: string, format: 'png' | 'svg'): Promise<Buffer | string> {
    let slug: string | null;
    try {
      slug = await this.store.findOwned(id, userId);
      if (slug === null) {
        if (await this.store.exists(id))
          throw new AppError(403, 'FORBIDDEN', 'Link is not owned by this user.');
        throw new AppError(404, 'NOT_FOUND', 'Link not found.');
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(503, 'INTERNAL', 'Link store unavailable.');
    }
    const shortUrl = `${this.publicBaseUrl}/${slug}`;
    return format === 'png'
      ? QRCode.toBuffer(shortUrl, { type: 'png' })
      : QRCode.toString(shortUrl, { type: 'svg' });
  }
}
