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
  it('rejects year zero before storage and accepts valid boundary years with exact microseconds', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const service = new LinkManagement(
      { query } as unknown as Pick<Pool, 'query'>,
      'https://short.example',
    );
    const cursor = (time: string) =>
      Buffer.from(JSON.stringify({ time, id })).toString('base64url');
    await expect(
      service.list(owner, { cursor: cursor('0000-01-01T00:00:00.123456Z') }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });
    expect(query).not.toHaveBeenCalled();
    for (const time of ['0001-01-01T00:00:00.000001Z', '9999-12-31T23:59:59.999999Z']) {
      await expect(service.list(owner, { cursor: cursor(time) })).resolves.toEqual({
        links: [],
        nextCursor: null,
      });
      expect(query.mock.lastCall?.[1]).toEqual([owner, time, id, 51]);
    }
  });
  it('preserves sanitized 503 for an actual list store failure with a valid cursor', async () => {
    const query = vi.fn().mockRejectedValue(new Error('private storage detail'));
    const service = new LinkManagement(
      { query } as unknown as Pick<Pool, 'query'>,
      'https://short.example',
    );
    const cursor = Buffer.from(
      JSON.stringify({ time: '0001-01-01T00:00:00.123456Z', id }),
    ).toString('base64url');
    await expect(service.list(owner, { cursor })).rejects.toMatchObject({
      statusCode: 503,
      code: 'INTERNAL',
      message: 'Link store unavailable.',
    });
    expect(query).toHaveBeenCalledOnce();
  });
});
