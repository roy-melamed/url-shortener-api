import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseUpstream, startPrivatePage, type PrivatePageConfig } from '../../scripts/private-page.ts';

const origin = 'http://127.0.0.1:8742';
const destinationUrl = 'https://example.invalid/document';
const shortUrl = 'http://127.0.0.1:8741/Abc1234';
const random = () => randomBytes(32).toString('base64url');
let directory: string;
let config: PrivatePageConfig;
let page: Awaited<ReturnType<typeof startPrivatePage>> | undefined;
let upstream: ReturnType<typeof createServer>;
let upstreamPath: string;
let credential: string;
let calls: number;
let clock: number;
let validRequest: boolean;
let respond: (res: ServerResponse) => void;

function created() {
  return { id: randomUUID(), slug: 'Abc1234', shortUrl, destinationUrl,
    createdAt: new Date().toISOString(), expiresAt: null };
}

function start() {
  return startPrivatePage(config, (options, callback) =>
    request({ ...options, socketPath: upstreamPath }, callback), () => clock);
}

describe('private page server', () => {
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'page-'));
  await chmod(directory, 0o700);
  upstreamPath = join(directory, 'mock.sock');
  config = { directory, keyFile: join(directory, 'credential'), upstream: 'http://127.0.0.1:8741' };
  credential = random();
  await writeFile(config.keyFile, credential, { mode: 0o600 });
  calls = 0;
  clock = Date.now();
  validRequest = false;
  respond = (res) => {
    res.writeHead(201, { 'content-type': 'application/json; charset=utf-8', 'x-ignored': 'discard' });
    res.end(JSON.stringify(created()));
  };
  upstream = createServer((req, res) => {
    calls++;
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (part: string) => { body += part; });
    req.on('end', () => {
      validRequest = req.method === 'POST' && req.url === '/v1/links' &&
        req.headers.authorization === `Bearer ${credential}` && !req.headers['x-page-proof'] &&
        !req.headers.cookie && !req.headers.origin && body === JSON.stringify({ destinationUrl });
      respond(res);
    });
  });
  await new Promise<void>((done, fail) => {
    upstream.once('error', fail);
    upstream.listen({ path: upstreamPath }, done);
  });
});

afterEach(async () => {
  await page?.close();
  page = undefined;
  await new Promise<void>((done) => upstream.close(() => done()));
  await rm(directory, { recursive: true, force: true });
});

interface Reply { status: number; headers: IncomingHttpHeaders; text: string }

function visit(path: string, body?: unknown, extra: Record<string, string> = {}, method = body === undefined ? 'GET' : 'POST') {
  const payload = body === undefined ? '' : JSON.stringify(body);
  return new Promise<Reply>((done, fail) => {
    const req = request({ socketPath: page!.socketPath, path, method, agent: false,
      headers: {
        host: '127.0.0.1:8742',
        ...(payload ? { origin, 'content-type': 'application/json', 'x-private-page': '1',
          'content-length': String(Buffer.byteLength(payload)) } : {}),
        ...extra,
      },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (part: string) => { text += part; });
      res.on('error', fail);
      res.on('end', () => done({ status: res.statusCode!, headers: res.headers, text }));
    });
    req.on('error', fail);
    req.end(payload);
  });
}

async function launchToken() {
  const url = new URL((await readFile(page!.launchPath, 'utf8')).trim());
  expect(url.origin).toBe(origin);
  expect(url.search).toBe('');
  expect(url.hash.length).toBe(44);
  return url.hash.slice(1);
}

async function authenticate() {
  const launch = await launchToken();
  const result = await visit('/session', { launch });
  expect(result.status).toBe(200);
  const proof = (JSON.parse(result.text) as { proof: string }).proof;
  expect(proof.length).toBe(43);
  expect(proof === launch).toBe(false);
  expect((await visit('/session', { launch })).status).toBe(403);
  return { 'x-page-proof': proof };
}

describe('private page', () => {
  it('uses private files and serves only the page assets with restrictive headers', async () => {
    page = await start();
    for (const path of [page.socketPath, page.launchPath]) {
      expect((await lstat(path)).mode & 0o777).toBe(0o600);
    }
    expect((await lstat(page.socketPath)).isSocket()).toBe(true);
    const root = await visit('/');
    expect(root.status).toBe(200);
    expect(root.text).toContain('src="./private.js"');
    expect(root.text).not.toContain('src="./shorten.js"');
    expect(root.headers['cache-control']).toBe('no-store');
    expect(root.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    for (const path of ['/styles.css', '/shorten.js', '/private.js']) {
      expect((await visit(path)).status).toBe(200);
    }
    for (const path of ['/launch.url', '/credential', '/create', '/?query', '/../private.js']) {
      expect((await visit(path)).status).toBe(404);
    }
    expect((await visit('/', undefined, { host: 'example.invalid' })).status).toBe(403);
    expect(calls).toBe(0);
  });

  it('rejects other origins, invalid envelopes and missing proofs before upstream I/O', async () => {
    page = await start();
    const launch = await launchToken();
    const rejected = await visit('/session', { launch }, { origin: 'https://example.invalid' });
    expect(rejected.status).toBe(403);
    expect(rejected.headers['access-control-allow-origin']).toBeUndefined();
    expect((await visit('/session', { launch: random() })).status).toBe(403);
    const proof = await authenticate();
    for (const headers of [
      { ...proof, origin: 'null' }, { ...proof, origin: '' }, { ...proof, origin: `${origin}/` },
      { ...proof, host: 'localhost:8742' }, { ...proof, 'content-type': 'text/plain' },
      { ...proof, 'x-private-page': '' }, { 'x-page-proof': random() }, {},
    ]) {
      expect((await visit('/create', { destinationUrl }, headers as Record<string, string>)).status).toBe(403);
    }
    expect((await visit('/create', undefined, {}, 'OPTIONS')).status).toBe(404);
    expect((await visit('/create?query', { destinationUrl }, proof)).status).toBe(404);
    for (const body of [{ destinationUrl, slug: 'abc' }, { destinationUrl: 'file:invalid' },
      { destinationUrl: 'https://user@example.invalid/' }, { destinationUrl: 'x'.repeat(2049) },
      { destinationUrl: 'x'.repeat(13_000) }]) {
      expect((await visit('/create', body, proof)).status).toBe(400);
    }
    expect(calls).toBe(0);
  });

  it('rejects excessive request headers before upstream dispatch', async () => {
    page = await start();
    const proof = await authenticate();
    const extra = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`x-test-${i}`, '1']));
    expect((await visit('/create', { destinationUrl }, { ...proof, ...extra })).status).toBe(403);
    expect(calls).toBe(0);
  });

  it('rejects excessive upstream response headers', async () => {
    page = await start();
    const proof = await authenticate();
    respond = (res) => {
      for (let i = 0; i < 65; i++) res.setHeader(`x-test-${i}`, '1');
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify(created()));
    };
    const failure = await visit('/create', { destinationUrl }, proof);
    expect(failure.status).toBe(502);
    expect(failure.text).toBe('');
    expect(calls).toBe(1);
  });

  it('reads the rotated credential and admits only one concurrent creation', async () => {
    page = await start();
    const proof = await authenticate();
    credential = random();
    await writeFile(config.keyFile, `${credential}\n`);
    const replies = await Promise.all([visit('/create', { destinationUrl }, proof), visit('/create', { destinationUrl }, proof)]);
    expect(replies.map((r) => r.status).sort()).toEqual([201, 403]);
    const success = replies.find((r) => r.status === 201)!;
    expect(success.text).toBe(JSON.stringify({ shortUrl }));
    expect(success.headers['x-ignored']).toBeUndefined();
    expect(validRequest).toBe(true);
    expect((await visit('/create', { destinationUrl }, proof)).status).toBe(403);
    expect(calls).toBe(1);
  });

  it.each(['redirect', 'malformed', 'wrong-origin', 'oversize', 'disconnect', 'healthz', 'readyz'])('stops after an uncertain %s response', async (mode) => {
    page = await start();
    const proof = await authenticate();
    respond = (res) => {
      if (mode === 'disconnect') { res.destroy(); return; }
      if (mode === 'redirect') {
        res.writeHead(307, { location: '/v1/links' });
        res.end('discard');
        return;
      }
      res.writeHead(201, { 'content-type': 'application/json' });
      if (mode === 'oversize') res.end('x'.repeat(17_000));
      else if (mode === 'malformed') res.end('discard');
      else if (mode === 'healthz' || mode === 'readyz') {
        res.end(JSON.stringify({ ...created(), slug: mode, shortUrl: `http://127.0.0.1:8741/${mode}` }));
      }
      else res.end(JSON.stringify({ ...created(), shortUrl: 'https://example.invalid/Abc1234' }));
    };
    const failure = await visit('/create', { destinationUrl }, proof);
    expect(failure.status).toBe(502);
    expect(failure.text).toBe('');
    expect(failure.headers.location).toBeUndefined();
    expect((await visit('/create', { destinationUrl }, proof)).status).toBe(403);
    expect(calls).toBe(1);
  });

  it('does not dispatch after a delayed credential read exceeds the deadline', async () => {
    let release!: (value: string) => void;
    const key = new Promise<string>((resolve) => { release = resolve; });
    let started!: () => void;
    const reading = new Promise<void>((resolve) => { started = resolve; });
    let dispatched = false;
    page = await startPrivatePage(config, () => {
      dispatched = true;
      throw new Error();
    }, () => clock, () => {
      started();
      return key;
    });
    const proof = await authenticate();
    const pending = visit('/create', { destinationUrl }, proof);
    await reading;
    clock += 5_001;
    release(random());
    expect((await pending).status).toBe(502);
    expect(dispatched).toBe(false);
    expect((await visit('/create', { destinationUrl }, proof)).status).toBe(403);
  });

  it('expires an unused launch', async () => {
    page = await start();
    const launch = await launchToken();
    clock += 120_001;
    expect((await visit('/session', { launch })).status).toBe(403);
    expect(calls).toBe(0);
  });

  it('expires a page proof', async () => {
    page = await start();
    const proof = await authenticate();
    clock += 300_001;
    expect((await visit('/create', { destinationUrl }, proof)).status).toBe(403);
    expect(calls).toBe(0);
  });

  it('refuses readable credentials and consumes the attempted write', async () => {
    page = await start();
    const proof = await authenticate();
    await chmod(config.keyFile, 0o644);
    expect((await visit('/create', { destinationUrl }, proof)).status).toBe(502);
    await chmod(config.keyFile, 0o600);
    expect((await visit('/create', { destinationUrl }, proof)).status).toBe(403);
    expect(calls).toBe(0);
  });

  it('refuses unsafe directories and preserves occupied paths', async () => {
    await chmod(directory, 0o755);
    await expect(start()).rejects.toThrow();
    await chmod(directory, 0o700);
    const occupied = join(directory, 'page.sock');
    await writeFile(occupied, 'occupied');
    await expect(start()).rejects.toThrow();
    expect(await readFile(occupied, 'utf8')).toBe('occupied');
  });

  it('accepts only literal numeric HTTP origins', () => {
    for (const value of ['http://localhost', 'https://127.0.0.1', 'http://127.1',
      'http://user@127.0.0.1', 'http://127.0.0.1:65536', 'http://127.0.0.1/',
      'http://127.0.0.1/path', 'http://127.0.0.1?', 'http://127.0.0.1#']) {
      expect(() => parseUpstream(value)).toThrow();
    }
    expect(parseUpstream(config.upstream).path).toBe('/v1/links');
    expect(parseUpstream(config.upstream).agent).toBe(false);
  });
});
});

describe('private browser adapter', () => {
  async function browser(statuses: number[]) {
    type Listener = (event: { type: string; key: string; preventDefault(): void;
      stopImmediatePropagation(): void }) => unknown;
    function element() {
      const listeners = new Map<string, Listener[]>();
      return {
        value: '', disabled: false, hidden: false, textContent: '',
        setAttribute() {}, removeAttribute() {}, focus() {}, select() {},
        addEventListener(type: string, listener: Listener, capture = false) {
          const list = listeners.get(type) ?? [];
          if (capture) list.unshift(listener);
          else list.push(listener);
          listeners.set(type, list);
        },
        async fire(type: string) {
          let stopped = false;
          const event = { type, key: 'Enter', preventDefault() {},
            stopImmediatePropagation() { stopped = true; } };
          for (const listener of listeners.get(type) ?? []) {
            await listener(event);
            if (stopped) break;
          }
        },
      };
    }
    const elements = new Map<string, ReturnType<typeof element>>();
    function getElementById(id: string) {
      const item = elements.get(id) ?? element();
      elements.set(id, item);
      return item;
    }
    const proofs: string[] = [];
    const proof = random();
    const copied: string[] = [];
    const timers = new Map<number, () => void>();
    const context = {
      URL, AbortSignal, document: { getElementById },
      location: { origin, hash: `#${random()}` },
      history: { replaceState() {} },
      navigator: { clipboard: { writeText(value: string) { copied.push(value); } } },
      setTimeout(callback: () => void, delay: number) { timers.set(delay, callback); return delay; },
      clearTimeout(id: number) { timers.delete(id); },
      async fetch(path: string, options: { headers: Record<string, string> }) {
        if (path === '/session') return { status: 200, json: async () => ({ proof }) };
        expect(path).toBe('/create');
        proofs.push(options.headers['X-Page-Proof']!);
        return { status: statuses.shift(), json: async () => ({ shortUrl }) };
      },
    };
    const base = new URL('../../ui/shorten/', import.meta.url);
    const controller = await readFile(new URL('shorten.js', base), 'utf8');
    const adapter = await readFile(new URL('private.js', base), 'utf8');
    runInNewContext(controller, context);
    await runInNewContext(adapter.replace("import './shorten.js';", '').replace(
      'void connect().catch(() => undefined);', 'connect();'), context);
    const destination = getElementById('destination');
    destination.value = destinationUrl;
    return { destination, proof, proofs, copied, timers,
      submit: () => getElementById('shorten-form').fire('submit'),
      enter: () => destination.fire('keydown'),
      button: getElementById('shorten'), result: getElementById('result'),
      section: getElementById('result-section'), copy: getElementById('copy'),
      status: getElementById('status') };
  }

  it('keeps the successful result and copy action after Enter and repeated submission', async () => {
    const view = await browser([201]);
    await view.enter();
    await view.submit();
    view.timers.get(0)?.();
    await view.enter();
    expect(view.proofs).toEqual([view.proof]);
    expect(view.button.disabled).toBe(true);
    expect(view.result.value).toBe(shortUrl);
    expect(view.section.hidden).toBe(false);
    expect(view.copy.disabled).toBe(false);
    expect(view.status.textContent).toBe('Short link ready.');
    await view.copy.fire('click');
    expect(view.copied).toEqual([shortUrl]);
  });

  it('allows correction after local validation and confirmed pre-write rejection', async () => {
    const view = await browser([400, 201]);
    for (const invalid of ['https:///example.invalid', 'https://example.invalid/\\path']) {
      view.destination.value = invalid;
      await view.enter();
    }
    expect(view.proofs).toEqual([]);
    view.destination.value = destinationUrl;
    await view.submit();
    expect(view.button.disabled).toBe(false);
    expect(view.timers.has(300000)).toBe(true);
    view.destination.value = 'https://example.invalid/corrected';
    await view.enter();
    expect(view.proofs).toEqual([view.proof, view.proof]);
    expect(view.result.value).toBe(shortUrl);
  });

  it('does not retry or overwrite an uncertain outcome', async () => {
    const view = await browser([502]);
    await view.submit();
    const message = view.status.textContent;
    expect(message).toContain('Reconcile');
    await view.enter();
    await view.submit();
    expect(view.proofs).toEqual([view.proof]);
    expect(view.status.textContent).toBe(message);
  });
});
