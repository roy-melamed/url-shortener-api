import { describe, expect, it } from 'vitest';
import { decodeStreamMessage, REPLAY_HORIZON_MS } from '../../src/analytics/stream-message.ts';
import { ulid } from '../../src/platform/ulid.ts';

const now = Date.UTC(2026, 10, 29);
const batch = 12_000;
function fields(eventId = ulid(now - 10_000)) {
  return [
    'eventId',
    eventId,
    'linkId',
    '123e4567-e89b-42d3-a456-426614174000',
    'day',
    '2026-11-29',
    'referrerHost',
    'example.invalid',
    'countryCode',
    'ZZ',
  ];
}

describe('local stream wire and replay boundary', () => {
  it('accepts the exact canonical schema and uses the earlier immutable timestamp', () => {
    expect(decodeStreamMessage(`${now - 20_000}-0`, fields(), now, batch)).toMatchObject({
      status: 'eligible',
      anchorMs: now - 20_000,
      message: { countryCode: 'ZZ', referrerHost: 'example.invalid' },
    });
    expect(decodeStreamMessage(`${now - 1}-0`, fields(), now, batch)).toMatchObject({
      status: 'eligible',
      anchorMs: now - 10_000,
    });
  });
  it('rejects exactly 48-hour-old entries including newly appended stale identities', () => {
    const old = now - REPLAY_HORIZON_MS;
    expect(decodeStreamMessage(`${now}-0`, fields(ulid(old)), now, batch)).toEqual({
      status: 'expired',
    });
    expect(decodeStreamMessage(`${old}-0`, fields(), now, batch)).toEqual({ status: 'expired' });
    expect(decodeStreamMessage(`${now}-0`, fields(ulid(old + batch)), now, batch)).toEqual({
      status: 'insufficient-lifetime',
    });
    expect(decodeStreamMessage(`${now}-0`, fields(ulid(old + batch + 1)), now, batch).status).toBe(
      'eligible',
    );
  });
  it('fails closed for future times, malformed IDs, duplicate or extra fields and oversized values', () => {
    expect(decodeStreamMessage(`${now + 1}-0`, fields(), now, batch).status).toBe('malformed');
    expect(decodeStreamMessage(`${now}-0`, fields(ulid(now + 1)), now, batch).status).toBe(
      'malformed',
    );
    expect(decodeStreamMessage('01-0', fields(), now, batch).status).toBe('malformed');
    expect(decodeStreamMessage(`${now}-0`, [...fields(), 'extra', 'x'], now, batch).status).toBe(
      'malformed',
    );
    const repeated = fields();
    repeated[8] = 'eventId';
    expect(decodeStreamMessage(`${now}-0`, repeated, now, batch).status).toBe('malformed');
    const large = fields();
    large[7] = 'a'.repeat(513);
    expect(decodeStreamMessage(`${now}-0`, large, now, batch).status).toBe('malformed');
    const ip = fields();
    ip[7] = '192.0.2.1';
    expect(decodeStreamMessage(`${now}-0`, ip, now, batch).status).toBe('malformed');
    expect(() => decodeStreamMessage(`${now}-0`, fields(), now, 0)).toThrow();
  });
});
