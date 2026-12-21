import { execFileSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import supertest from 'supertest';
import { loadConfig } from '../../src/platform/config.ts';
import { createLogger } from '../../src/platform/logger.ts';
import { buildApp, buildLocalDemo } from '../../src/app.ts';
import { AppError } from '../../src/platform/errors.ts';
import type { FastifyInstance } from 'fastify';

/**
 * URL-7 scaffolding acceptance (design §5.1, §8.2, FR-7.2/FR-9.3/FR-10.1):
 *  - `/healthz` liveness responds (AC-FR-9.3);
 *  - every error (incl. 404) uses the consistent §5.1 envelope with requestId;
 *  - requestId honors `x-request-id`, else a ULID;
 *  - ONE structured JSON log line per request with a `requestId` field.
 */

const config = loadConfig({
  DATABASE_URL: 'postgres://user:pass@localhost:5432/urlshortener',
  NODE_ENV: 'test',
});

class MemoryDestination {
  readonly chunks: string[] = [];
  write(chunk: string): void {
    this.chunks.push(chunk);
  }
  get lines(): string[] {
    return this.chunks.join('').split('\n').filter(Boolean);
  }
  parsed(): Record<string, unknown>[] {
    return this.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  }
}

function makeApp(): { app: FastifyInstance; destination: MemoryDestination } {
  const destination = new MemoryDestination();
  const app = buildApp({ config, logger: createLogger(config, { destination }) });
  return { app, destination };
}

describe('isolated local shortener demo', () => {
  const host = '127.0.0.1:3080';
  const destinationUrl = 'https://github.com/roy-melamed/ai-squad';
  const create = (app: FastifyInstance, payload: Record<string, unknown> = { destinationUrl }) =>
    app.inject({ method: 'POST', url: '/demo/links', headers: { host }, payload });
  const get = (app: FastifyInstance, url: string) =>
    app.inject({ method: 'GET', url, headers: { host } });

  it.runIf(process.env.TEST_LOCAL_DEMO === 'true')('isolates the Compose app across restart', async () => {
    const docker = (...args: string[]) =>
      execFileSync('docker', args, { encoding: 'utf8', timeout: 15_000 }).trim();
    const compose = (...args: string[]) => docker('compose', '--profile', 'demo', ...args);
    const publisher = compose('ps', '-q', 'demo');
    const api = compose('ps', '-q', 'demo-api');
    const inspect = (id: string, field: string) =>
      JSON.parse(docker('inspect', '--format', `{{json .${field}}}`, id));
    const verifyIsolation = () => {
      expect(inspect(api, 'HostConfig.NetworkMode')).toBe('none');
      expect(inspect(api, 'NetworkSettings.Ports') ?? {}).toEqual({});
      const isolation = docker('exec', api, 'node', '-e', `
        const fs = require('node:fs');
        const dir = '/run/shortener';
        console.log(JSON.stringify({
          interfaces: Object.keys(require('node:os').networkInterfaces()),
          routes: fs.readFileSync('/proc/net/route', 'utf8').trim().split('\\n').slice(1),
          tmpfs: fs.statfsSync(dir).type === 0x01021994,
          socket: fs.statSync(dir + '/api.sock').isSocket(),
        }));
      `);
      expect(JSON.parse(isolation)).toEqual({ interfaces: ['lo'], routes: [], tmpfs: true, socket: true });
      expect(inspect(publisher, 'NetworkSettings.Ports')).toEqual({
        '3080/tcp': [{ HostIp: '127.0.0.1', HostPort: '3080' }],
      });
      const networks = Object.keys(inspect(publisher, 'NetworkSettings.Networks'));
      expect(networks).toHaveLength(1);
      const options = JSON.parse(docker('network', 'inspect', '--format', '{{json .Options}}', networks[0]!));
      expect(options['com.docker.network.bridge.enable_icc']).toBe('false');
      expect(options['com.docker.network.bridge.enable_ip_masquerade']).toBe('false');
      expect(inspect(publisher, 'Mounts')).toEqual([
        expect.objectContaining({ Type: 'volume', Destination: '/run/shortener', RW: false }),
      ]);
      const source = inspect(publisher, 'Config.Cmd').at(-1) as string;
      expect(source.match(/createConnection\(.*\)/g)).toEqual(["createConnection('/run/shortener/api.sock')"]);
      for (const id of [api, publisher]) {
        expect(inspect(id, 'Config.User')).toBe('node');
        expect(inspect(id, 'HostConfig.ReadonlyRootfs')).toBe(true);
        expect(inspect(id, 'HostConfig.CapDrop')).toContain('ALL');
      }
    };
    const verifyPage = async () => {
      const page = await fetch(`http://${host}/`, {
        redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(3000),
      });
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('data-local-demo="true"');
    };
    verifyIsolation();
    await verifyPage();
    docker('restart', '--timeout', '3', api);
    await vi.waitFor(verifyPage, { timeout: 15_000, interval: 500 });
    verifyIsolation();
  }, 45_000);

  it('keeps anonymous creation out of the normal app and private routes out of the demo', async () => {
    const { app } = makeApp();
    const demo = buildLocalDemo();
    try {
      expect((await create(app)).statusCode).toBe(404);
      expect((await get(app, '/demo/presets')).statusCode).toBe(404);
      for (const url of ['/session', '/create', '/v1/links']) {
        expect((await demo.inject({ method: 'POST', url, headers: { host } })).statusCode).toBe(404);
      }
      expect((await get(demo, '/private.js')).statusCode).toBe(404);
      const page = await get(demo, '/');
      expect(page.body).toContain('data-local-demo="true"');
      expect(page.body).not.toContain('private.js');
      expect((await get(demo, '/shorten.js')).statusCode).toBe(200);
      expect((await get(demo, '/styles.css')).statusCode).toBe(200);
      expect((await get(demo, '/demo/presets')).json()).toEqual([
        { label: 'URL Shortener API', destinationUrl: 'https://github.com/roy-melamed/url-shortener-api' },
        { label: 'AI Squad', destinationUrl },
      ]);
    } finally {
      await Promise.all([app.close(), demo.close()]);
    }
  });

  it('keeps the POST same-origin, clears stale results and reports creation failures', async () => {
    const app = buildLocalDemo(() => 0);
    try {
      const origin = `http://${host}`;
      const opaque = await app.inject({
        method: 'POST', url: '/demo/links', headers: { host, origin: 'null' }, payload: { destinationUrl },
      });
      expect(opaque.statusCode).toBe(403);
      const elements = new Map<string, Record<string, unknown>>();
      function element(id: string) {
        const existing = elements.get(id);
        if (existing) return existing;
        const node: Record<string, unknown> = {
          setAttribute() {},
          append() {},
          replaceWith(replacement: Record<string, unknown>) { elements.set(id, replacement); },
          addEventListener(name: string, handler: unknown) { node[name] = handler; },
        };
        elements.set(id, node);
        return node;
      }
      const document = {
        documentElement: { dataset: { localDemo: 'true' } },
        getElementById: element,
        createElement: element,
        querySelector: element,
      };
      let post: RequestInit | undefined;
      let outage = false;
      const fetch = async (url: string, options: RequestInit) => {
        if (outage) throw new Error('Offline');
        if (options.method === 'POST') post = options;
        const res = await app.inject({
          method: post ? 'POST' : 'GET',
          url,
          headers: { host, origin, 'content-type': 'application/json' },
          payload: typeof options.body === 'string' ? options.body : undefined,
        });
        const retry = res.headers['retry-after'];
        return new Response(res.body, {
          status: res.statusCode,
          headers: retry ? { 'Retry-After': String(retry) } : {},
        });
      };
      runInNewContext((await get(app, '/shorten.js')).body, {
        document, fetch, location: { origin }, URL, AbortSignal,
      });
      await new Promise((resolve) => setImmediate(resolve));
      element('destination').value = destinationUrl;
      const submit = element('shorten-form').submit as (event: { preventDefault(): void }) => Promise<void>;
      await submit({ preventDefault() {} });
      expect(post).toMatchObject({
        mode: 'same-origin', credentials: 'omit', redirect: 'error',
        referrer: '', referrerPolicy: 'strict-origin',
      });
      expect(element('result').value).toMatch(/^http:\/\/127\.0\.0\.1:3080\/d\/[A-Za-z0-9]{7}$/);
      for (let i = 0; i < 9; i++) expect((await create(app)).statusCode).toBe(201);
      await submit({ preventDefault() {} });
      expect(element('status').textContent).toContain('Creation limit reached. Try again in 60 seconds.');
      expect(element('result').value).toBe('');
      expect(element('copy').disabled).toBe(true);
      outage = true;
      await submit({ preventDefault() {} });
      expect(element('status').textContent).toContain('Demo unavailable.');
      expect(element('shorten').disabled).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('creates a real local redirect and expires it at five minutes', async () => {
    let time = Date.UTC(2026, 0, 1);
    const app = buildLocalDemo(() => time);
    try {
      const response = await create(app);
      expect(response.statusCode).toBe(201);
      expect(response.headers['cache-control']).toBe('no-store');
      const body = response.json<{ shortUrl: string; expiresAt: string }>();
      const short = new URL(body.shortUrl);
      expect(short.origin).toBe(`http://${host}`);
      expect(short.pathname).toMatch(/^\/d\/[A-Za-z0-9]{7}$/);
      expect(body.expiresAt).toBe(new Date(time + 300_000).toISOString());
      time += 299_999;
      const redirect = await get(app, short.pathname);
      expect(redirect.statusCode).toBe(302);
      expect(redirect.headers.location).toBe(destinationUrl);
      expect(redirect.headers['cache-control']).toBe('no-store');
      time++;
      const expired = await get(app, short.pathname);
      expect(expired.statusCode).toBe(410);
      expect(expired.headers.location).toBeUndefined();
      expect(expired.body).toContain('expired');
      expect((await get(app, short.pathname)).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('rejects destination variants, caller overrides and untrusted origins', async () => {
    const app = buildLocalDemo();
    try {
      for (const value of [
        destinationUrl.replace('https:', 'http:'),
        `${destinationUrl}/`, `${destinationUrl}?next=1`, `${destinationUrl}#fragment`,
        `${destinationUrl} `, 'https://github.com/roy-melamed/other',
        'https://github.com.example/roy-melamed/ai-squad', null,
      ]) {
        expect((await create(app, { destinationUrl: value })).statusCode).toBe(400);
      }
      expect((await create(app, { destinationUrl, slug: 'custom' })).statusCode).toBe(400);
      expect((await create(app, { destinationUrl, expiresAt: null })).statusCode).toBe(400);
      for (const headers of [{ host: 'other.example' }, { host, origin: 'https://other.example' }]) {
        const response = await app.inject({ method: 'POST', url: '/demo/links', headers, payload: { destinationUrl } });
        expect(response.statusCode).toBe(403);
      }
    } finally {
      await app.close();
    }
  });

  it('charges the matched route before parsing and leaves reads available', async () => {
    const app = buildLocalDemo(() => 0);
    try {
      await app.ready();
      // Check registration directly, independently of the raw URL spelling.
      const routes = app.printRoutes({ includeHooks: true, commonPrefix: false });
      expect(routes).toMatch(/demo\/links \(POST\)\n[^\n]*onRequest[^\n]*limitDemoCreation/);
      for (let i = 0; i < 10; i++) {
        const res = await app.inject({
          method: 'POST', url: '/demo/links?source=local', headers: { host },
          payload: { destinationUrl: 'a'.repeat(1025) },
        });
        expect(res.statusCode).toBe(413);
      }
      expect((await create(app)).statusCode).toBe(429);
      expect((await get(app, '/demo/presets')).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('bounds storage when admitted requests finish together and recovers on expiry', async () => {
    let time = 0;
    const app = buildLocalDemo(() => time);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let waiting = 0;
    app.addHook('preHandler', async () => {
      waiting++;
      await gate;
    });
    const writes: Promise<number>[] = [];
    try {
      // Delay completion in memory so ten separate quota windows fill the actual store.
      for (let batch = 1; batch <= 10; batch++) {
        for (let i = 0; i < 10; i++) writes.push(create(app).then((r) => r.statusCode));
        await vi.waitFor(() => expect(waiting).toBe(batch * 10), { interval: 5 });
        time += 60_000;
      }
      release();
      expect(await Promise.all(writes)).toEqual(Array(100).fill(201));
      const full = await create(app);
      expect(full.statusCode).toBe(503);
      expect(full.headers['retry-after']).toBe('300');
      time += 300_000;
      expect((await create(app)).statusCode).toBe(201);
    } finally {
      release();
      await Promise.allSettled(writes);
      await app.close();
    }
  });

  it('counts rejected attempts and restores capacity after the rolling minute', async () => {
    let time = 0;
    const app = buildLocalDemo(() => time);
    try {
      expect((await create(app, {})).statusCode).toBe(400);
      for (let i = 0; i < 9; i++) expect((await create(app)).statusCode).toBe(201);
      const limited = await create(app);
      expect(limited.statusCode).toBe(429);
      expect(limited.headers['retry-after']).toBe('60');
      time = 59_999;
      expect((await create(app)).statusCode).toBe(429);
      time++;
      expect((await create(app)).statusCode).toBe(201);
    } finally {
      await app.close();
    }
  });
});

describe('buildApp (dual-entrypoint skeleton, AD-12)', () => {
  it('serves /healthz liveness with no dependency checks (AC-FR-9.3)', async () => {
    const { app } = makeApp();
    await app.ready();
    const response = await supertest(app.server).get('/healthz');
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.body).toEqual({ status: 'ok' });
    await app.close();
  });

  it('returns the §5.1 JSON envelope for an unmatched route (404)', async () => {
    const { app } = makeApp();
    await app.ready();
    const response = await supertest(app.server).get('/definitely-missing');
    expect(response.status).toBe(404);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.body.error.code).toBe('NOT_FOUND');
    expect(typeof response.body.error.message).toBe('string');
    expect(typeof response.body.error.requestId).toBe('string');
    expect(response.body.error.requestId.length).toBeGreaterThan(0);
    await app.close();
  });

  it('honors an inbound x-request-id header as the requestId', async () => {
    const { app, destination } = makeApp();
    app.get('/echo-id', async (request) => ({ requestId: request.id }));
    await app.ready();
    const response = await supertest(app.server)
      .get('/echo-id')
      .set('x-request-id', 'gw-correlation-123');
    expect(response.body.requestId).toBe('gw-correlation-123');
    await app.close();
    expect(destination.parsed()[0]).toMatchObject({ requestId: 'gw-correlation-123' });
  });

  it('generates a ULID requestId when no header is supplied', async () => {
    const { app } = makeApp();
    app.get('/echo-id', async (request) => ({ requestId: request.id }));
    await app.ready();
    const response = await supertest(app.server).get('/echo-id');
    expect(response.body.requestId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    await app.close();
  });

  it('wraps AppError into the envelope with its code, status and details', async () => {
    const { app } = makeApp();
    app.get('/conflict', async () => {
      throw new AppError(409, 'CONFLICT', 'Slug taken.', [{ field: 'slug', issue: 'taken' }]);
    });
    await app.ready();
    const response = await supertest(app.server).get('/conflict');
    expect(response.status).toBe(409);
    expect(response.body.error).toMatchObject({
      code: 'CONFLICT',
      message: 'Slug taken.',
      details: [{ field: 'slug', issue: 'taken' }],
    });
    expect(typeof response.body.error.requestId).toBe('string');
    await app.close();
  });

  it('maps schema validation failures to 400 VALIDATION_ERROR', async () => {
    const { app } = makeApp();
    app.post(
      '/validate',
      {
        schema: {
          body: {
            type: 'object',
            required: ['destinationUrl'],
            properties: { destinationUrl: { type: 'string' } },
          },
        },
      },
      async () => ({ ok: true }),
    );
    await app.ready();
    const response = await supertest(app.server).post('/validate').send({});
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(Array.isArray(response.body.error.details)).toBe(true);
    expect(response.body.error.details[0].field).toBe('body');
    expect(response.body.error.details[0].issue).toContain('destinationUrl');
    await app.close();
  });

  it('collapses unexpected errors to a safe INTERNAL envelope (no stack leak)', async () => {
    const { app } = makeApp();
    app.get('/boom', async () => {
      throw new Error('sensitive internal detail with a stack');
    });
    await app.ready();
    const response = await supertest(app.server).get('/boom');
    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL');
    expect(response.body.error.message).toBe('Internal server error.');
    expect(JSON.stringify(response.body)).not.toContain('sensitive');
    expect(JSON.stringify(response.body)).not.toContain('stack');
    await app.close();
  });

  it('emits exactly one structured log line per request with requestId (FR-10.1/§8.2)', async () => {
    const { app, destination } = makeApp();
    await app.ready();
    await supertest(app.server).get('/healthz');

    const lines = destination.parsed();
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line).toMatchObject({
      route: '/healthz',
      method: 'GET',
      status: 200,
      msg: 'request completed',
    });
    expect(typeof line.requestId).toBe('string');
    expect(typeof line.durationMs).toBe('number');
    await app.close();
  });
});
