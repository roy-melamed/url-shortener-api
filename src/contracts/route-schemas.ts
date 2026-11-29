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
const destination = {
  type: 'string',
  minLength: 1,
  maxLength: 2048,
  pattern: '^[hH][tT][tT][pP][sS]?://',
  description:
    'HTTP(S) URL with hostname; runtime parses with WHATWG URL and rejects surrounding whitespace and control characters.',
};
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
const accountCredentials = (registration: boolean) =>
  object({
    email: {
      type: 'string',
      format: 'email',
      maxLength: 254,
      description:
        'Runtime additionally applies its existing strict email validation and lowercases the address.',
    },
    password: {
      type: 'string',
      minLength: registration ? 6 : 1,
      maxLength: 128,
      description: registration
        ? 'Runtime requires at least 12 UTF-16 code units, at most 128 Unicode code points, and valid UTF-8 round-trip. JSON Schema length counts Unicode code points; its minimum is necessary but not sufficient.'
        : 'Runtime requires 1–128 Unicode code points and valid UTF-8 round-trip.',
    },
  });
const accountToken = object({
  token: {
    type: 'string',
    maxLength: 128,
    description:
      'Runtime enforces the appropriate opaque token prefix, canonical identifier, secret shape and token state.',
  },
});
const accountSession = object({
  accessToken: text,
  refreshToken: text,
  tokenType: { type: 'string', enum: ['Bearer'] },
  expiresIn: { type: 'integer', enum: [900] },
});

export const routeSchemas = {
  accountRegister: {
    body: accountCredentials(true),
    response: responses(
      {
        201: object({
          id: uuid,
          email: { type: 'string', format: 'email' },
          emailVerified: { type: 'boolean', enum: [false] },
        }),
      },
      [400, 409, 413, 415, 503],
    ),
  },
  accountLogin: {
    body: accountCredentials(false),
    response: responses({ 200: accountSession }, [400, 401, 413, 415, 503]),
  },
  accountRefresh: {
    body: accountToken,
    response: responses({ 200: accountSession }, [400, 401, 413, 415, 503]),
  },
  accountVerify: {
    body: accountToken,
    response: responses({ 204: { type: 'null' } }, [400, 401, 413, 415, 503]),
  },
  accountDelete: {
    security: jwtSecurity,
    description: 'JWT session only; API keys cannot delete accounts.',
    response: responses({ 204: { type: 'null' } }, [401, 503]),
  },
  health: { response: { 200: object({ status: { type: 'string', enum: ['ok'] } }) } },
  ready: {
    response: responses({ 200: object({ status: { type: 'string', enum: ['ok'] } }) }, [503]),
  },
  redirect: {
    params: object({ slug: text }),
    response: responses({ 302: { type: 'null' } }, [404, 410, 503]),
  },
  keyCreate: {
    security: jwtSecurity,
    description: 'JWT only; API-key credentials cannot manage keys.',
    body: object({ name: { type: 'string', minLength: 1, maxLength: 128, pattern: '\\S' } }),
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
        destinationUrl: destination,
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
      {
        cursor: {
          type: 'string',
          minLength: 1,
          maxLength: 256,
          pattern: '^[A-Za-z0-9_-]+$',
          description: 'Base64url encoded cursor containing a valid timestamp and canonical UUID.',
        },
        pageSize: { type: 'integer', minimum: 1, maximum: 100 },
      },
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
    body: object({ destinationUrl: destination }),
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
  const names = Object.entries(routeSchemas).find(([, schema]) => schema === documentation);
  const name = names?.[0];
  const limited = [
    'linkCreate',
    'linkList',
    'linkGet',
    'linkPatch',
    'linkDisable',
    'linkDelete',
    'analytics',
    'qr',
  ].includes(name ?? '');
  const header = (description?: string) => ({
    schema: { type: 'string' },
    ...(description ? { description } : {}),
  });
  const schema = documentation as { response?: Record<string, unknown> };
  const output = Object.fromEntries(
    Object.keys(schema.response ?? {}).map((status) => {
      const headers: Record<string, object> = {};
      if (name === 'redirect' && status === '302') headers.Location = header();
      if (status === '429' || (name === 'linkCreate' && status === '409'))
        headers['Retry-After'] = header('Present when retry is advised.');
      if (limited) {
        for (const h of ['RateLimit-Limit', 'RateLimit-Remaining', 'RateLimit-Reset'])
          headers[h] = header('Present when the authenticated limiter is reached.');
      }
      if (
        name === 'redirect' ||
        name?.startsWith('key') ||
        name?.startsWith('account') ||
        name === 'linkCreate' ||
        name === 'linkList' ||
        (name === 'analytics' && ['200', '403', '404', '503'].includes(status)) ||
        (name === 'qr' && status === '200')
      )
        headers['Cache-Control'] = header('no-store when applied by the route.');
      if (name?.startsWith('key') || name?.startsWith('account'))
        headers.Pragma = header('no-cache');
      if (name === 'qr' && status === '200') headers['Content-Disposition'] = header();
      const content =
        name === 'qr' && status === '200'
          ? {
              'image/png': { schema: schema.response?.['200'] },
              'image/svg+xml': { schema: { type: 'string' } },
            }
          : undefined;
      return [status, { headers, ...(content ? { content } : {}) }];
    }),
  );
  return { 'x-contract': { ...documentation, 'x-output': output } } as unknown as FastifySchema;
}
