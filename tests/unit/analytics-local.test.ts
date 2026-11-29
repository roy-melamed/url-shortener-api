import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { ClickAggregator } from '../../src/analytics/aggregate.ts';
import { AnalyticsMaintenance } from '../../src/analytics/maintenance.ts';
import { ulid } from '../../src/platform/ulid.ts';
import type { ClickMessage } from '../../src/redirect/service.ts';
import { canonicalReferrerHost } from '../../src/redirect/referrer.ts';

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
      { ...good, referrerHost: 'www.example.invalid' },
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
  });
  it('rejects invalid maintenance times without opening storage', async () => {
    const connect = vi.fn();
    const service = new AnalyticsMaintenance({ connect } as unknown as Pick<Pool, 'connect'>);
    await expect(service.run(new Date(NaN))).rejects.toThrow('Invalid maintenance time.');
    expect(connect).not.toHaveBeenCalled();
  });
});
