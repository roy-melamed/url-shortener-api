import { Ajv } from 'ajv';
import addFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import type { LightMyRequestResponse } from 'fastify';
import { buildApp } from '../../src/app.ts';
import { ApiKeys } from '../../src/auth/api-keys.ts';
import { BearerAuthentication } from '../../src/auth/bearer-auth.ts';
import { IdempotencyBusy, LinkCreation } from '../../src/links/create.ts';
import { LinkManagement } from '../../src/management/service.ts';
import type { AnalyticsRead } from '../../src/analytics/read.ts';
import type { QrService } from '../../src/qr/service.ts';
import { RedirectService } from '../../src/redirect/service.ts';
import { loadConfig } from '../../src/platform/config.ts';
import { AppError } from '../../src/platform/errors.ts';
import { InProcessRequestLimiter } from '../../src/platform/request-limiter.ts';
import { MemoryApiKeyStore } from '../helpers/api-key-memory-store.ts';
import { MemoryLinkCreationStore } from '../helpers/link-creation-memory-store.ts';
import { generateRuntimeOpenApi } from './offline-generator.ts';

const user = '11111111-1111-4111-8111-111111111111';
const linkId = '22222222-2222-4222-8222-222222222222';
const baseLink = {
  id: linkId,
  slug: 'Fixture',
  shortUrl: 'https://short.example.invalid/Fixture',
  destinationUrl: 'https://example.invalid/',
  createdAt: '2026-01-01T00:00:00.000Z',
  expiresAt: null,
};

describe('runtime responses against captured route contracts', () => {
  it('checks JSON responses, auth precedence, no-body statuses and QR media types', async () => {
    const doc = await generateRuntimeOpenApi();
    const store = new MemoryApiKeyStore();
    store.users.add(user);
    const apiKeys = new ApiKeys(store);
    const authentication = new BearerAuthentication({
      apiKeys,
      accessTokens: { verify: async () => user },
    });
    const linkStore = new MemoryLinkCreationStore();
    linkStore.owners.set(user, true);
    const links = new LinkCreation({
      store: linkStore,
      publicBaseUrl: 'https://short.example.invalid',
    });
    const realManagement = new LinkManagement(
      {
        query: async () => ({ rows: [] }),
      } as never,
      'https://short.example.invalid',
    );
    const management = {
      list: realManagement.list.bind(realManagement),
      get: async () => ({ ...baseLink, disabled: false }),
      edit: async () => ({ ...baseLink, disabled: false }),
      setDisabled: async () => {},
      delete: async () => {},
    } as unknown as LinkManagement;
    const analytics = {
      get: async (id: string) => {
        if (id.startsWith('33333333')) throw new AppError(403, 'FORBIDDEN', 'Not owned.');
        if (id.startsWith('44444444')) throw new AppError(404, 'NOT_FOUND', 'Not found.');
        if (id.startsWith('55555555')) throw new AppError(503, 'INTERNAL', 'Unavailable.');
        return {
          totalClicks: '9007199254740993',
          referrerBreakdown: [{ referrerHost: '(direct)', count: '1' }],
          countryBreakdown: [{ country: null, label: 'unknown', count: '1' }],
        };
      },
    } as unknown as AnalyticsRead;
    const qr = {
      generate: async (_id: string, _user: string, format: string) =>
        format === 'svg' ? '<svg></svg>' : Buffer.from('fixture-png'),
    } as unknown as QrService;
    const redirect = new RedirectService({
      store: {
        lookup: async (slug) =>
          slug === 'Missing'
            ? null
            : {
                id: linkId,
                revision: '1',
                disabled: false,
                expires_at: slug === 'Expired' ? new Date('2000-01-01T00:00:00Z') : null,
                destination: 'https://example.invalid/',
              },
      },
    });
    const limiter = new InProcessRequestLimiter();
    const app = buildApp({
      config: loadConfig({ DATABASE_URL: 'fixture-only', LOG_LEVEL: 'silent' }),
      bearerAuth: { authentication, apiKeys },
      links,
      management,
      analytics,
      qr,
      redirect,
      requestLimiter: limiter,
    });
    const auth = { authorization: 'Bearer synthetic-test-token' };
    const ajv = new Ajv({ strict: false });
    (addFormats as unknown as (instance: Ajv) => void)(ajv);
    const paths = doc.paths as Record<
      string,
      Record<
        string,
        {
          responses: Record<
            string,
            { content?: Record<string, { schema: object }>; headers?: Record<string, object> }
          >;
          requestBody: { content: Record<string, { schema: object }> };
          parameters: Array<{ name: string; schema: object }>;
        }
      >
    >;
    const json = (path: string, method: string, status: number, reply: LightMyRequestResponse) => {
      expect(reply.statusCode).toBe(status);
      const media = reply.headers['content-type']?.split(';')[0];
      expect(media).toBe('application/json');
      const schema =
        paths[path]![method]!.responses[String(reply.statusCode)]!.content![media!]!.schema;
      const valid = ajv.compile(schema);
      expect(valid(reply.json()), JSON.stringify(valid.errors)).toBe(true);
    };
    const requestSchema = (path: string, method: string) =>
      paths[path]![method]!.requestBody.content['application/json']!.schema;
    const rateHeaders = (path: string, status: number, reply: LightMyRequestResponse) => {
      const headers = paths[path]!.get!.responses[String(status)]!.headers!;
      for (const name of ['RateLimit-Limit', 'RateLimit-Remaining', 'RateLimit-Reset']) {
        expect(headers[name]).toBeDefined();
        expect(reply.headers[name.toLowerCase()]).toMatch(/^\d+$/);
      }
    };
    try {
      const health = await app.inject({ url: '/healthz' });
      expect(health.statusCode).toBe(200);
      json('/healthz', 'get', 200, health);
      const anonymous = await app.inject({ url: '/v1/links/not-a-uuid/analytics' });
      expect(anonymous.statusCode).toBe(401);
      json('/v1/links/{id}/analytics', 'get', 401, anonymous);
      const invalid = await app.inject({ url: '/v1/links/not-a-uuid/analytics', headers: auth });
      expect(invalid.statusCode).toBe(400);
      json('/v1/links/{id}/analytics', 'get', 400, invalid);
      const counted = await app.inject({
        url: `/v1/links/${linkId}/analytics?from=2026-01-01&to=2026-01-02`,
        headers: auth,
      });
      expect(counted.statusCode).toBe(200);
      json('/v1/links/{id}/analytics', 'get', 200, counted);
      rateHeaders('/v1/links/{id}/analytics', 200, counted);
      expect(counted.json().totalClicks).toBe('9007199254740993');
      const unpaired = await app.inject({
        url: `/v1/links/${linkId}/analytics?from=2026-01-01`,
        headers: auth,
      });
      expect(unpaired.statusCode).toBe(400);
      json('/v1/links/{id}/analytics', 'get', 400, unpaired);
      const oversizedRange = await app.inject({
        url: `/v1/links/${linkId}/analytics?from=2026-01-01&to=2026-02-01`,
        headers: auth,
      });
      expect(oversizedRange.statusCode).toBe(400);
      for (const [prefix, status] of [
        ['33333333', 403],
        ['44444444', 404],
        ['55555555', 503],
      ] as const) {
        const response = await app.inject({
          url: `/v1/links/${prefix}-2222-4222-8222-222222222222/analytics`,
          headers: auth,
        });
        expect(response.statusCode).toBe(status);
        json('/v1/links/{id}/analytics', 'get', status, response);
      }
      for (const format of ['png', 'svg'] as const) {
        const image = await app.inject({
          url: `/v1/links/${linkId}/qr?format=${format}`,
          headers: auth,
        });
        expect(image.statusCode).toBe(200);
        expect(image.headers['content-type']).toMatch(
          format === 'png' ? /^image\/png/ : /^image\/svg\+xml/,
        );
        expect(Object.keys(paths['/v1/links/{id}/qr']!.get!.responses['200']!.content!)).toContain(
          format === 'png' ? 'image/png' : 'image/svg+xml',
        );
      }
      const invalidQr = await app.inject({
        url: `/v1/links/${linkId}/qr?format=jpeg`,
        headers: auth,
      });
      expect(invalidQr.statusCode).toBe(400);
      json('/v1/links/{id}/qr', 'get', 400, invalidQr);
      const created = await app.inject({
        method: 'POST',
        url: '/v1/auth/api-keys',
        headers: auth,
        payload: { name: 'fixture' },
      });
      expect(created.statusCode).toBe(201);
      json('/v1/auth/api-keys', 'post', 201, created);
      for (const name of ['', '   ', 'x'.repeat(129)]) {
        expect(ajv.validate(requestSchema('/v1/auth/api-keys', 'post'), { name })).toBe(false);
        expect(
          (
            await app.inject({
              method: 'POST',
              url: '/v1/auth/api-keys',
              headers: auth,
              payload: { name },
            })
          ).statusCode,
        ).toBe(400);
      }
      const listed = await app.inject({ url: '/v1/auth/api-keys', headers: auth });
      json('/v1/auth/api-keys', 'get', 200, listed);
      const apiKeyHeaders = { authorization: `Bearer ${created.json().key as string}` };
      const keyDenied = await app.inject({ url: '/v1/auth/api-keys', headers: apiKeyHeaders });
      expect(keyDenied.statusCode).toBe(401);
      json('/v1/auth/api-keys', 'get', 401, keyDenied);
      const keyAllowed = await app.inject({
        url: `/v1/links/${linkId}/analytics`,
        headers: apiKeyHeaders,
      });
      expect(keyAllowed.statusCode).toBe(200);
      json('/v1/links/{id}/analytics', 'get', 200, keyAllowed);
      const revoked = await app.inject({
        method: 'DELETE',
        url: `/v1/auth/api-keys/${created.json().id}`,
        headers: auth,
      });
      expect(revoked.statusCode).toBe(204);
      expect(revoked.body).toBe('');
      const createdLink = await app.inject({
        method: 'POST',
        url: '/v1/links',
        headers: auth,
        payload: { destinationUrl: 'https://example.invalid/' },
      });
      expect(createdLink.statusCode).toBe(201);
      json('/v1/links', 'post', 201, createdLink);
      const badLinkBeforeAuth = await app.inject({
        method: 'POST',
        url: '/v1/links',
        payload: { destinationUrl: 'not-a-url' },
      });
      expect(badLinkBeforeAuth.statusCode).toBe(400);
      json('/v1/links', 'post', 400, badLinkBeforeAuth);
      for (const destinationUrl of ['', 'not-a-url', 'ftp://example.invalid', 'x'.repeat(2049)]) {
        for (const [method, path, url] of [
          ['post', '/v1/links', '/v1/links'],
          ['patch', '/v1/links/{id}', `/v1/links/${linkId}`],
        ] as const) {
          expect(ajv.validate(requestSchema(path, method), { destinationUrl })).toBe(false);
          const reply = await app.inject({
            method: method.toUpperCase() as 'POST' | 'PATCH',
            url,
            headers: auth,
            payload: { destinationUrl },
          });
          expect(reply.statusCode).toBe(400);
        }
      }
      const cursor = paths['/v1/links']!.get!.parameters.find(
        (p: { name: string }) => p.name === 'cursor',
      )!.schema;
      for (const value of ['', '*', 'a'.repeat(257)]) {
        expect(ajv.validate(cursor, value)).toBe(false);
        expect(
          (
            await app.inject({
              url: `/v1/links?cursor=${encodeURIComponent(value)}`,
              headers: auth,
            })
          ).statusCode,
        ).toBe(400);
      }
      const originalCreate = links.create.bind(links);
      links.create = async () => {
        throw new IdempotencyBusy();
      };
      const busy = await app.inject({
        method: 'POST',
        url: '/v1/links',
        headers: { ...auth, 'idempotency-key': 'busy' },
        payload: { destinationUrl: 'https://example.invalid/' },
      });
      links.create = originalCreate;
      json('/v1/links', 'post', 409, busy);
      expect(busy.headers['retry-after']).toBe('1');
      expect(paths['/v1/links']!.post!.responses['409']!.headers!['Retry-After']).toBeDefined();
      const listing = await app.inject({ url: '/v1/links?pageSize=5', headers: auth });
      expect(listing.statusCode).toBe(200);
      expect(listing.headers['cache-control']).toBe('no-store');
      json('/v1/links', 'get', 200, listing);
      const fetched = await app.inject({ url: `/v1/links/${linkId}`, headers: auth });
      json('/v1/links/{id}', 'get', 200, fetched);
      const edited = await app.inject({
        method: 'PATCH',
        url: `/v1/links/${linkId}`,
        headers: auth,
        payload: { destinationUrl: 'https://example.invalid/' },
      });
      json('/v1/links/{id}', 'patch', 200, edited);
      for (const response of [
        await app.inject({
          method: 'PUT',
          url: `/v1/links/${linkId}/disabled`,
          headers: auth,
          payload: { disabled: true },
        }),
        await app.inject({ method: 'DELETE', url: `/v1/links/${linkId}`, headers: auth }),
      ]) {
        expect(response.statusCode).toBe(204);
        expect(response.body).toBe('');
      }
      for (const method of ['GET', 'HEAD'] as const) {
        const response = await app.inject({ method, url: '/Fixture' });
        expect(response.statusCode).toBe(302);
        expect(response.headers.location).toBe('https://example.invalid/');
        expect(response.body).toBe('');
      }
      const headDenied = await app.inject({ method: 'HEAD', url: `/v1/links/${linkId}/analytics` });
      expect(headDenied.statusCode).toBe(401);
      expect(headDenied.body).toBe('');
      expect(paths['/v1/links/{id}/analytics']!.head!.responses['401']!.content).toBeUndefined();
      const headHealth = await app.inject({ method: 'HEAD', url: '/healthz' });
      expect(headHealth.statusCode).toBe(200);
      expect(headHealth.body).toBe('');
      expect(paths['/healthz']!.head!.responses['200']!.content).toBeUndefined();
      for (const [slug, status] of [
        ['Missing', 404],
        ['Expired', 410],
      ] as const) {
        const response = await app.inject({ url: `/${slug}` });
        expect(response.statusCode).toBe(status);
        json('/{slug}', 'get', status, response);
      }
      while (limiter.storedRequestCount < 101) {
        // One API-key request has its own quota; fill only the user quota.
        const decision = limiter.consume(`user:${user}`);
        if (!decision.allowed) break;
      }
      const throttled = await app.inject({ url: `/v1/links/${linkId}/analytics`, headers: auth });
      expect(throttled.statusCode).toBe(429);
      expect(throttled.headers['retry-after']).toBeDefined();
      rateHeaders('/v1/links/{id}/analytics', 429, throttled);
      expect(
        paths['/v1/links/{id}/analytics']!.get!.responses['429']!.headers!['Retry-After'],
      ).toBeDefined();
      json('/v1/links/{id}/analytics', 'get', 429, throttled);
    } finally {
      await app.close();
    }
  });
});
