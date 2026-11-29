import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { ClickAggregator } from '../../src/analytics/aggregate.ts';
import { AnalyticsMaintenance } from '../../src/analytics/maintenance.ts';
import { ulid } from '../../src/platform/ulid.ts';
import type { ClickMessage } from '../../src/redirect/service.ts';
import { canonicalReferrerHost, isCanonicalReferrerHost } from '../../src/redirect/referrer.ts';
import { RedirectService } from '../../src/redirect/service.ts';

describe('local analytics input boundaries', () => {
  it('rejects malformed, excess, and non-contract data before opening storage', async () => {
    const connect = vi.fn();
    const service = new ClickAggregator({ connect } as unknown as Pick<Pool, 'connect'>);
    const good: ClickMessage = {
      eventId: ulid(),
      linkId: '11111111-1111-4111-8111-111111111111',
      day: '2026-01-01',
      referrerHost: 'example.invalid',
      countryCode: 'US',
    };
    for (const bad of [
      { ...good, eventId: 'invalid' },
      { ...good, day: '2026-02-30' },
      { ...good, day: '0000-01-01' },
      { ...good, referrerHost: '192.0.2.1' },
      { ...good, referrerHost: '[2001:db8::1]' },
      { ...good, referrerHost: '3221225985' },
      { ...good, referrerHost: '0xc0000201' },
      { ...good, referrerHost: '192.0.2.1.' },
      { ...good, referrerHost: 'EXAMPLE.INVALID' },
      { ...good, countryCode: 'usa' },
      { ...good, visitorIp: '192.0.2.1' },
    ])
      await expect(service.aggregate([bad])).rejects.toThrow('Invalid click message.');
    await expect(service.aggregate(Array.from({ length: 101 }, () => good))).rejects.toThrow(
      'Invalid click batch.',
    );
    expect(connect).not.toHaveBeenCalled();
  });
  it('shares producer normalization for valid DNS and direct sentinel', () => {
    expect(canonicalReferrerHost('https://WWW.Example.Invalid/path?private=x')).toBe(
      'example.invalid',
    );
    expect(canonicalReferrerHost(undefined)).toBe('(direct)');
    expect(canonicalReferrerHost('http://3221225985/')).toBe('(direct)');
    expect(isCanonicalReferrerHost('www.example.invalid')).toBe(true);
    expect(isCanonicalReferrerHost('example.invalid')).toBe(true);
    expect(isCanonicalReferrerHost('(direct)')).toBe(true);
    expect(isCanonicalReferrerHost('3221225985')).toBe(false);
  });
  it('accepts actual emitted producer messages without re-normalizing valid wire hosts', async () => {
    const linkId = '11111111-1111-4111-8111-111111111111';
    const messages: ClickMessage[] = [];
    const producer = new RedirectService({
      store: {
        lookup: async () => ({
          id: linkId,
          revision: '0',
          expires_at: null,
          disabled: false,
          destination: 'https://destination.example.invalid/',
        }),
      },
      producer: {
        enqueue: async (message) => {
          messages.push(message);
        },
      },
    });
    for (const referrer of [
      'https://www.www.example.invalid/private?x=private',
      'https://www.example.invalid/',
      undefined,
    ])
      await producer.resolve('Example', '192.0.2.123', referrer);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(messages.map((message) => message.referrerHost)).toEqual([
      'www.example.invalid',
      'example.invalid',
      '(direct)',
    ]);
    expect(JSON.stringify(messages)).not.toContain('192.0.2.123');
    expect(JSON.stringify(messages)).not.toContain('private');
    const query = vi.fn(async (sql: string, values?: unknown[]) => {
      if (sql.includes('INSERT INTO click_event_dedup'))
        return { rows: (values![0] as string[]).map((event_id) => ({ event_id })) };
      if (sql.startsWith('SELECT id FROM links')) return { rows: [{ id: linkId }] };
      return { rows: [] };
    });
    const release = vi.fn();
    const connect = vi.fn().mockResolvedValue({ query, release });
    const consumer = new ClickAggregator({ connect } as unknown as Pick<Pool, 'connect'>);
    expect(await consumer.aggregate(messages)).toEqual({ accepted: 3, duplicates: 0, orphaned: 0 });
    expect(connect).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });
  it('rejects invalid maintenance times without opening storage', async () => {
    const connect = vi.fn();
    const service = new AnalyticsMaintenance({ connect } as unknown as Pick<Pool, 'connect'>);
    await expect(service.run(new Date(NaN))).rejects.toThrow('Invalid maintenance time.');
    expect(connect).not.toHaveBeenCalled();
  });
});
