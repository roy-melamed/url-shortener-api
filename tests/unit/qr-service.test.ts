import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { PostgresQrLinkStore, QrService } from '../../src/qr/service.ts';

describe('QR ownership persistence', () => {
  it('uses parameterized owner-scoped slug lookup and existence lookup', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ slug: 'Abc1234' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ '?column?': 1 }] });
    const store = new PostgresQrLinkStore({ query } as unknown as Pick<Pool, 'query'>);
    expect(await store.findOwned('id', 'user')).toBe('Abc1234');
    expect(query).toHaveBeenNthCalledWith(
      1,
      'SELECT slug FROM links WHERE id = $1 AND user_id = $2',
      ['id', 'user'],
    );
    expect(await store.findOwned('id', 'other')).toBeNull();
    expect(await store.exists('id')).toBe(true);
    expect(query).toHaveBeenNthCalledWith(3, 'SELECT 1 FROM links WHERE id = $1', ['id']);
  });
  it('fails closed if the store is unavailable', async () => {
    const qr = new QrService(
      {
        findOwned: async () => {
          throw new Error('database secret');
        },
        exists: async () => false,
      },
      'https://short.example.invalid',
    );
    await expect(qr.generate('id', 'user', 'png')).rejects.toMatchObject({
      statusCode: 503,
      code: 'INTERNAL',
      message: 'Link store unavailable.',
    });
  });
});
