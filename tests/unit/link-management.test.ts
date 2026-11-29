import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { LinkManagement } from '../../src/management/service.ts';

const owner = '11111111-1111-4111-8111-111111111111';
const id = '22222222-2222-4222-8222-222222222222';

describe('link management failure and cursor boundaries', () => {
  it('sanitizes database failures without exposing details', async () => {
    const query = vi.fn().mockRejectedValue(new Error('credential or database detail'));
    const service = new LinkManagement(
      { query } as unknown as Pick<Pool, 'query'>,
      'https://short.example',
    );
    await expect(service.get(id, owner)).rejects.toMatchObject({
      statusCode: 503,
      code: 'INTERNAL',
      message: 'Link store unavailable.',
    });
  });
  it('rejects malformed cursors and unknown parameters without touching the database', async () => {
    const query = vi.fn();
    const service = new LinkManagement(
      { query } as unknown as Pick<Pool, 'query'>,
      'https://short.example',
    );
    const cursor = Buffer.from(
      JSON.stringify({ time: '2026-02-30T00:00:00.000000Z', id }),
    ).toString('base64url');
    for (const input of [
      { cursor },
      { cursor: 'invalid!' },
      { pageSize: '0' },
      { pageSize: '101' },
      { pageSize: ['1', '2'] },
      { extra: 'x' },
    ])
      await expect(service.list(owner, input)).rejects.toMatchObject({ statusCode: 400 });
    expect(query).not.toHaveBeenCalled();
  });
});
