import { generateKeyPairSync } from 'node:crypto';
import jsQR from 'jsqr';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.ts';
import { ApiKeys } from '../../src/auth/api-keys.ts';
import { BearerAuthentication } from '../../src/auth/bearer-auth.ts';
import { JoseAccessTokens } from '../../src/auth/crypto.ts';
import { LinkCreation } from '../../src/links/create.ts';
import { loadConfig } from '../../src/platform/config.ts';
import { InProcessRequestLimiter } from '../../src/platform/request-limiter.ts';
import { QrService } from '../../src/qr/service.ts';
import { MemoryApiKeyStore } from '../helpers/api-key-memory-store.ts';
import { MemoryLinkCreationStore } from '../helpers/link-creation-memory-store.ts';

const decode = jsQR as unknown as (
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
) => { data: string } | null;
const owner = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const now = new Date('2026-11-20T12:00:00Z');
const tokens = new JoseAccessTokens({
  ...generateKeyPairSync('rsa', { modulusLength: 2048 }),
  issuer: 'fixture',
  audience: 'fixture',
  kid: 'fixture',
});
const apps: FastifyInstance[] = [];
afterEach(async () => Promise.all(apps.splice(0).map((app) => app.close())).then(() => undefined));

async function fixture() {
  const store = new MemoryLinkCreationStore();
  store.owners.set(owner, true);
  const authStore = new MemoryApiKeyStore();
  authStore.users.add(owner);
  authStore.users.add(other);
  const apiKeys = new ApiKeys(authStore);
  const auth = new BearerAuthentication({ apiKeys, accessTokens: tokens, now: () => now });
  const origin = 'https://short.example.invalid';
  const links = new LinkCreation({ store, publicBaseUrl: origin, now: () => now });
  const qr = new QrService(
    {
      findOwned: async (id, userId) => {
        const link = store.links.get(id);
        return link?.userId === userId ? link.slug : null;
      },
      exists: async (id) => store.links.has(id),
    },
    origin,
  );
  const app = buildApp({
    config: loadConfig({ DATABASE_URL: 'fixture-only', LOG_LEVEL: 'silent' }),
    links,
    qr,
    bearerAuth: { authentication: auth, apiKeys },
    requestLimiter: new InProcessRequestLimiter(),
  });
  apps.push(app);
  const jwt = await tokens.issue(owner, now);
  const otherJwt = await tokens.issue(other, now);
  const key = await apiKeys.create(owner, { name: 'qr' }, now);
  const created = await app.inject({
    method: 'POST',
    url: '/v1/links',
    headers: { authorization: `Bearer ${jwt}` },
    payload: { destinationUrl: 'https://destination.example.invalid/private' },
  });
  expect(created.statusCode).toBe(201);
  const link = created.json<{ id: string; shortUrl: string }>();
  const get = (suffix: string, token?: string) =>
    app.inject({
      url: `/v1/links/${link.id}/qr${suffix}`,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
  return { app, store, link, jwt, otherJwt, key, get };
}

function decodeSvg(svg: string): string | undefined {
  const size = Number(/viewBox="0 0 (\d+) \d+"/.exec(svg)?.[1]);
  const path = /stroke="#000000" d="([^"]+)"/.exec(svg)?.[1];
  expect(size).toBeGreaterThan(0);
  expect(path).toBeDefined();
  const scale = 4,
    width = size * scale;
  const pixels = new Uint8ClampedArray(width * width * 4).fill(255);
  let x = 0,
    y = 0;
  for (const command of path!.matchAll(/M(\d+) ([\d.]+)h(\d+)|m(\d+) 0h(\d+)/g)) {
    if (command[1]) {
      x = Number(command[1]);
      y = Math.floor(Number(command[2]));
    } else x += Number(command[4]);
    const length = Number(command[3] ?? command[5]);
    for (let row = y * scale; row < (y + 1) * scale; row++)
      for (let col = x * scale; col < (x + length) * scale; col++) {
        const pos = (row * width + col) * 4;
        pixels[pos] = pixels[pos + 1] = pixels[pos + 2] = 0;
      }
    x += length;
  }
  return decode(pixels, width, width)?.data;
}

describe('QR downloads', () => {
  it('decodes default PNG and SVG to the exact created short URL for JWT and API key', async () => {
    const f = await fixture();
    const png = await f.get('', f.jwt);
    expect(png.statusCode).toBe(200);
    expect(png.headers['content-type']).toMatch(/^image\/png/);
    expect(png.headers['content-disposition']).toBe('attachment; filename="qr.png"');
    expect(png.headers['cache-control']).toBe('no-store');
    const image = PNG.sync.read(png.rawPayload);
    expect(decode(new Uint8ClampedArray(image.data), image.width, image.height)?.data).toBe(
      f.link.shortUrl,
    );
    const svg = await f.get('?format=svg', f.key.key);
    expect(svg.statusCode).toBe(200);
    expect(svg.headers['content-type']).toMatch(/^image\/svg\+xml/);
    expect(svg.headers['content-disposition']).toBe('attachment; filename="qr.svg"');
    expect(decodeSvg(svg.body)).toBe(f.link.shortUrl);
    expect(svg.headers['cache-control']).toBe('no-store');
  });
  it('rejects non-owner, unauthenticated, malformed, unknown and unsupported requests', async () => {
    const f = await fixture();
    expect((await f.get('', f.otherJwt)).statusCode).toBe(403);
    expect((await f.get('')).statusCode).toBe(401);
    expect((await f.get('', 'invalid')).statusCode).toBe(401);
    for (const query of ['?format=gif', '?format=png&format=svg', '?color=red']) {
      const result = await f.get(query, f.jwt);
      expect(result.statusCode).toBe(400);
      expect(result.json().error.code).toBe('VALIDATION_ERROR');
    }
    const headers = { authorization: `Bearer ${f.jwt}` };
    expect((await f.app.inject({ url: '/v1/links/not-a-uuid/qr', headers })).statusCode).toBe(400);
    expect(
      (await f.app.inject({ url: '/v1/links/33333333-3333-4333-8333-333333333333/qr', headers }))
        .statusCode,
    ).toBe(404);
    expect(f.store.links.size).toBe(1);
  });
});
