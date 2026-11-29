import type { ClickMessage } from '../redirect/service.ts';
import { validateClickMessage } from './aggregate.ts';

export const REPLAY_HORIZON_MS = 48 * 60 * 60 * 1000;
const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const FIELDS = ['countryCode', 'day', 'eventId', 'linkId', 'referrerHost'];
const MAX_FIELD_BYTES = 512;
const MAX_ENTRY_BYTES = 2048;

export type DecodedStreamMessage =
  | { status: 'eligible'; message: ClickMessage; anchorMs: number }
  | { status: 'malformed' | 'expired' | 'insufficient-lifetime' };

/**
 * Decode only the pinned wire schema. `entryId` is the original Redis XADD
 * id, never a claim/retry time. Call with an explicit trusted wall clock.
 * A near-expiry entry cannot enter a transaction; it must remain uncounted.
 */
export function decodeStreamMessage(
  entryId: string,
  fields: readonly string[],
  nowMs: number,
  batchLifetimeMs: number,
): DecodedStreamMessage {
  if (
    !Number.isSafeInteger(nowMs) ||
    nowMs < 0 ||
    !Number.isSafeInteger(batchLifetimeMs) ||
    batchLifetimeMs < 1
  )
    throw new Error('Invalid stream clock or batch lifetime.');
  if (
    typeof entryId !== 'string' ||
    entryId.length > 64 ||
    !/^(0|[1-9]\d*)-(0|[1-9]\d*)$/.test(entryId)
  )
    return { status: 'malformed' };
  const appendedAt = Number(entryId.slice(0, entryId.indexOf('-')));
  if (!Number.isSafeInteger(appendedAt) || appendedAt > nowMs) return { status: 'malformed' };
  if (!Array.isArray(fields) || fields.length !== FIELDS.length * 2) return { status: 'malformed' };
  let size = 0;
  const values = new Map<string, string>();
  for (let i = 0; i < fields.length; i += 2) {
    const name = fields[i];
    const value = fields[i + 1];
    if (typeof name !== 'string' || typeof value !== 'string') return { status: 'malformed' };
    const nameSize = Buffer.byteLength(name);
    const valueSize = Buffer.byteLength(value);
    size += nameSize + valueSize;
    if (
      nameSize > MAX_FIELD_BYTES ||
      valueSize > MAX_FIELD_BYTES ||
      size > MAX_ENTRY_BYTES ||
      !FIELDS.includes(name) ||
      values.has(name)
    )
      return { status: 'malformed' };
    values.set(name, value);
  }
  const message: ClickMessage = {
    eventId: values.get('eventId')!,
    linkId: values.get('linkId')!,
    day: values.get('day')!,
    referrerHost: values.get('referrerHost')!,
    countryCode: values.get('countryCode')!,
  };
  try {
    validateClickMessage(message);
  } catch {
    return { status: 'malformed' };
  }
  let createdAt = 0;
  for (const digit of message.eventId.slice(0, 10))
    createdAt = createdAt * 32 + ULID_ALPHABET.indexOf(digit);
  if (!Number.isSafeInteger(createdAt) || createdAt > nowMs) return { status: 'malformed' };
  const anchorMs = Math.min(createdAt, appendedAt);
  const remaining = REPLAY_HORIZON_MS - (nowMs - anchorMs);
  if (remaining <= 0) return { status: 'expired' };
  if (remaining <= batchLifetimeMs) return { status: 'insufficient-lifetime' };
  return { status: 'eligible', message, anchorMs };
}
