import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { AnalyticsRead, parseAnalyticsRange } from '../../src/analytics/read.ts';

describe('analytics read boundaries', () => {
  it.each([
    ['non-owner', true, 403],
    ['absent', false, 404],
  ] as const)('uses exactly one analytics query for %s', async (_name, present, statusCode) => {
    const query = vi.fn().mockResolvedValueOnce({
      rows: [
        {
          present,
          owned: false,
          totalClicks: null,
          referrerBreakdown: null,
          countryBreakdown: null,
        },
      ],
    });
    const service = new AnalyticsRead({ query } as unknown as Pick<Pool, 'query'>);
    await expect(service.get('id', 'principal', null)).rejects.toMatchObject({ statusCode });
    expect(query).toHaveBeenCalledTimes(1);
  });
  it('validates strict UTC date ranges and cardinality without local timezone', () => {
    expect(parseAnalyticsRange({})).toBeNull();
    expect(parseAnalyticsRange({ from: '2024-02-29', to: '2024-03-01' })).toEqual({
      from: '2024-02-29',
      to: '2024-03-01',
    });
    for (const query of [
      { from: '2026-01-01' },
      { from: '2026-01-01', to: '2026-02-01' },
      { from: '2026-02-30', to: '2026-03-01' },
      { from: '0000-01-01', to: '0000-01-02' },
      { from: ['2026-01-01', '2026-01-02'], to: '2026-01-03' },
      { extra: 'x' },
    ])
      expect(() => parseAnalyticsRange(query)).toThrow('Invalid analytics request.');
  });
  it('uses a single owner-anchored query, distinguishes missing via boolean and sanitizes storage errors', async () => {
    const result = { totalClicks: '9007199254740993', referrerBreakdown: [], countryBreakdown: [] };
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ ...result, owned: true, present: true }] })
      .mockResolvedValueOnce({ rows: [{ present: true, owned: false }] })
      .mockResolvedValueOnce({ rows: [{ present: false, owned: false }] })
      .mockRejectedValueOnce(new Error('private storage detail'));
    const service = new AnalyticsRead({ query } as unknown as Pick<Pool, 'query'>);
    expect(await service.get('id', 'owner', null)).toEqual(result);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]![0]).toContain('WHERE id=$1 AND user_id=$2');
    expect(query.mock.calls[0]![1]).toEqual(['id', 'owner']);
    await expect(service.get('id', 'other', null)).rejects.toMatchObject({ statusCode: 403 });
    expect(query).toHaveBeenCalledTimes(2);
    await expect(service.get('id', 'owner', null)).rejects.toMatchObject({ statusCode: 404 });
    expect(query).toHaveBeenCalledTimes(3);
    await expect(service.get('id', 'owner', null)).rejects.toMatchObject({
      statusCode: 503,
      code: 'INTERNAL',
      message: 'Analytics store unavailable.',
    });
  });
});
