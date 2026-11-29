/**
 * Documentation-only Fastify schema extension. It must not be used as
 * Fastify's request validator or response serializer: those would change
 * pre-handler precedence and the existing runtime wire behavior.
 */
import { ERROR_CODES } from '../platform/errors.ts';
import type { FastifySchema } from 'fastify';

const text = { type: 'string' };
const uuid = {
  type: 'string',
  format: 'uuid',
  pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
};
const date = { type: 'string', format: 'date-time' };
const nullableDate = { ...date, nullable: true };
const object = (properties: object, required: string[] = Object.keys(properties)) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const error = object({
  error: object(
    {
      code: { type: 'string', enum: ERROR_CODES },
      message: text,
      requestId: text,
      details: { type: 'array', items: object({ field: text, issue: text }) },
      suggestions: { type: 'array', items: text },
    },
    ['code', 'message', 'requestId'],
  ),
});
const link = object({
  id: uuid,
  slug: text,
  shortUrl: text,
  destinationUrl: text,
  createdAt: date,
  expiresAt: nullableDate,
  disabled: { type: 'boolean' },
});
const createdLink = object({
  id: uuid,
  slug: text,
  shortUrl: text,
  destinationUrl: text,
  createdAt: date,
  expiresAt: nullableDate,
});
const keyMetadata = {
  id: uuid,
  name: text,
  keyPrefix: text,
  createdAt: date,
  lastUsedAt: nullableDate,
  revokedAt: nullableDate,
};
const id = object({ id: uuid });
const security = [{ jwtBearer: [] }, { apiKeyBearer: [] }];
const jwtSecurity = [{ jwtBearer: [] }];
const responses = (success: Record<string, unknown>, statuses: number[]) => ({
  ...success,
  ...Object.fromEntries([...statuses, 500].map((status) => [String(status), error])),
});
const authErrors = [400, 401, 403, 404, 429, 503];

export const routeSchemas = {
  health: { response: { 200: object({ status: { type: 'string', enum: ['ok'] } }) } },
  redirect: {
    params: object({ slug: text }),
    response: responses({ 302: { type: 'null' } }, [404, 410, 503]),
  },
  keyCreate: {
    security: jwtSecurity,
    description: 'JWT only; API-key credentials cannot manage keys.',
    body: object({ name: { type: 'string', minLength: 1, maxLength: 128 } }),
    response: responses({ 201: object({ ...keyMetadata, key: text }) }, [400, 401, 413, 415, 503]),
  },
  keyList: {
    security: jwtSecurity,
    description: 'JWT only; API-key credentials cannot manage keys.',
    response: responses(
      { 200: object({ keys: { type: 'array', items: object(keyMetadata) } }) },
      [401, 503],
    ),
  },
  keyDelete: {
    security: jwtSecurity,
    description: 'JWT only; API-key credentials cannot manage keys.',
    params: id,
    response: responses({ 204: { type: 'null' } }, [400, 401, 404, 503]),
  },
  linkCreate: {
    security,
    headers: object(
      { 'idempotency-key': { type: 'string', minLength: 1, maxLength: 255, pattern: '^[!-~]+$' } },
      [],
    ),
    body: object(
      {
        destinationUrl: { type: 'string', maxLength: 2048 },
        slug: { type: 'string', minLength: 3, maxLength: 50, pattern: '^[a-zA-Z0-9]{3,50}$' },
        expiresAt: nullableDate,
      },
      ['destinationUrl'],
    ),
    response: responses({ 201: createdLink }, [400, 401, 403, 409, 413, 415, 429, 503]),
  },
  linkList: {
    security,
    querystring: object(
      { cursor: text, pageSize: { type: 'integer', minimum: 1, maximum: 100 } },
      [],
    ),
    response: responses(
      {
        200: object({
          links: { type: 'array', items: link },
          nextCursor: { type: 'string', nullable: true },
        }),
      },
      [400, 401, 429, 503],
    ),
  },
  linkGet: { security, params: id, response: responses({ 200: link }, authErrors) },
  linkPatch: {
    security,
    params: id,
    body: object({ destinationUrl: { type: 'string', minLength: 1, maxLength: 2048 } }),
    response: responses({ 200: link }, [...authErrors, 413, 415]),
  },
  linkDisable: {
    security,
    params: id,
    body: object({ disabled: { type: 'boolean' } }),
    response: responses({ 204: { type: 'null' } }, [...authErrors, 413, 415]),
  },
  linkDelete: { security, params: id, response: responses({ 204: { type: 'null' } }, authErrors) },
  analytics: {
    security,
    params: id,
    description:
      'from and to must be paired UTC dates; the half-open range spans 1–30 days. Total is all-time.',
    querystring: object(
      { from: { type: 'string', format: 'date' }, to: { type: 'string', format: 'date' } },
      [],
    ),
    response: responses(
      {
        200: object({
          totalClicks: { type: 'string', pattern: '^(0|[1-9][0-9]*)$' },
          referrerBreakdown: {
            type: 'array',
            items: object({
              referrerHost: text,
              count: { type: 'string', pattern: '^(0|[1-9][0-9]*)$' },
            }),
          },
          countryBreakdown: {
            type: 'array',
            items: object({
              country: { type: 'string', nullable: true },
              label: text,
              count: { type: 'string', pattern: '^(0|[1-9][0-9]*)$' },
            }),
          },
        }),
      },
      authErrors,
    ),
  },
  qr: {
    security,
    params: id,
    querystring: object({ format: { type: 'string', enum: ['png', 'svg'] } }, []),
    response: responses({ 200: { type: 'string', format: 'binary' } }, authErrors),
  },
} as const;

export function contractSchema(documentation: object) {
  return { 'x-contract': documentation } as unknown as FastifySchema;
}
