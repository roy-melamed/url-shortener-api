/*
 * Run with Node 22+ and --experimental-strip-types --disable-warning=ExperimentalWarning.
 * Set PRIVATE_PAGE_DIR to an existing owner-only 0700 directory, PRIVATE_PAGE_KEY_FILE
 * to an owner-only bearer file, and PRIVATE_PAGE_UPSTREAM to a numeric HTTP origin.
 * Forward local 127.0.0.1:8742 over SSH to page.sock in that directory. Keep the
 * existing 8741 tunnel for short links. Open the URL in launch.url privately within
 * two minutes. One launch permits one creation. Stop and reconcile any uncertain
 * outcome before starting another session. Remove stale files only after confirming
 * the previous process has stopped. Never publish the directory or its contents.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, open, readFile, realpath, unlink } from 'node:fs/promises';
import { createServer, request, type IncomingMessage, type RequestOptions, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const origin = 'http://127.0.0.1:8742';
const linkOrigin = 'http://127.0.0.1:8741';
const launchLifetime = 120_000;
const sessionLifetime = 300_000;
const timeout = 5_000;
const maxHeaderCount = 64;
const json = 'application/json';
const token = () => randomBytes(32).toString('base64url');

export interface PrivatePageConfig {
  directory: string;
  keyFile: string;
  upstream: string;
}

type Transport = (options: RequestOptions, callback: (response: IncomingMessage) => void) => ReturnType<typeof request>;

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error('Private page unavailable.');
}

export function parseUpstream(value: string): RequestOptions {
  const match = /^http:\/\/(\[[0-9a-fA-F:]+\]|[0-9.]+)(?::([1-9][0-9]{0,4}))?$/.exec(value);
  requireValid(match && match[0] === value);
  const raw = match[1]!;
  const hostname = raw.startsWith('[') ? raw.slice(1, -1) : raw;
  const port = Number(match[2] ?? 80);
  requireValid(isIP(hostname) !== 0 && port <= 65535);
  return { protocol: 'http:', hostname, port, method: 'POST', path: '/v1/links', agent: false };
}

async function readBearer(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    requireValid(info.isFile() && info.uid === process.getuid!() && (info.mode & 0o7077) === 0);
    requireValid(info.size > 0 && info.size <= 4096);
    const buffer = Buffer.alloc(4097);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    requireValid(bytesRead === info.size);
    const value = buffer.subarray(0, bytesRead).toString('latin1').replace(/\r?\n$/, '');
    requireValid(value.length > 0 && !/[^A-Za-z0-9._~+/=-]/.test(value));
    return value;
  } finally {
    await file.close();
  }
}

function matches(value: unknown, expected: string): boolean {
  return typeof value === 'string' && expected.length === 43 && value.length === 43 &&
    !/[^A-Za-z0-9_-]/.test(value) && timingSafeEqual(Buffer.from(value), Buffer.from(expected));
}

function validDestination(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048 || value !== value.trim() ||
      !/^https?:\/\/[^/\\?#]/i.test(value) || value.includes('\\') ||
      Array.from(value).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) return false;
  try {
    const url = new URL(value);
    return Boolean(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}

async function readJson(message: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of message) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    requireValid(size <= limit);
    chunks.push(bytes);
  }
  requireValid(message.complete);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  const body: unknown = JSON.parse(text);
  requireValid(body && typeof body === 'object' && !Array.isArray(body));
  // Both ends serialize compact JSON. Reject duplicate names and ambiguous encodings.
  requireValid(JSON.stringify(body) === text);
  return body as Record<string, unknown>;
}

function single(message: IncomingMessage, name: string): string | undefined {
  const values = message.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

async function safeResult(response: IncomingMessage, destination: string): Promise<string> {
  requireValid(response.rawHeaders.length <= maxHeaderCount * 2);
  requireValid(response.statusCode === 201 && !response.headers.location && !response.headers['content-encoding']);
  requireValid(/^application\/json(?:;\s*charset=utf-8)?$/i.test(single(response, 'content-type') ?? ''));
  const body = await readJson(response, 16_384);
  requireValid(Object.keys(body).sort().join(',') === 'createdAt,destinationUrl,expiresAt,id,shortUrl,slug');
  requireValid(typeof body.id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(body.id));
  requireValid(typeof body.createdAt === 'string' && new Date(body.createdAt).toISOString() === body.createdAt);
  requireValid(body.destinationUrl === destination && body.expiresAt === null);
  requireValid(typeof body.slug === 'string' && /^[a-zA-Z0-9]{7}$/.test(body.slug));
  requireValid(body.slug !== 'healthz' && body.slug !== 'readyz');
  const shortUrl = `${linkOrigin}/${body.slug}`;
  requireValid(body.shortUrl === shortUrl);
  return shortUrl;
}

async function createLink(target: RequestOptions, keyFile: string, destinationUrl: string, send: Transport,
  readKey: typeof readBearer, remaining: () => number) {
  const bearer = await readKey(keyFile);
  const payload = JSON.stringify({ destinationUrl });
  return new Promise<string>((accept, reject) => {
    const budget = remaining();
    requireValid(budget > 0);
    const outgoing = send({
      ...target,
      maxHeaderSize: 8192,
      headers: {
        authorization: `Bearer ${bearer}`,
        'content-type': json,
        'content-length': Buffer.byteLength(payload),
        connection: 'close',
      },
    }, (response) => {
      void safeResult(response, destinationUrl).then(accept, () => {
        response.destroy();
        reject(new Error());
      }).finally(() => clearTimeout(timer));
    });
    outgoing.maxHeadersCount = 0;
    const timer = setTimeout(() => {
      outgoing.destroy();
      reject(new Error());
    }, budget);
    outgoing.once('error', () => {
      clearTimeout(timer);
      reject(new Error());
    });
    outgoing.once('upgrade', (_response, socket) => {
      socket.destroy();
      clearTimeout(timer);
      reject(new Error());
    });
    outgoing.end(payload);
  });
}

async function loadAssets() {
  const base = new URL('../ui/shorten/', import.meta.url);
  const assets = new Map<string, { type: string; content: string }>();
  for (const name of ['index.html', 'styles.css', 'shorten.js', 'private.js']) {
    let content = await readFile(new URL(name, base), 'utf8');
    if (name === 'index.html') {
      const script = 'src="./shorten.js"';
      requireValid(content.split(script).length === 2);
      content = content.replace(script, 'src="./private.js"');
    }
    const type = name.endsWith('.js') ? 'text/javascript' : name.endsWith('.css') ? 'text/css' : 'text/html';
    assets.set(name === 'index.html' ? '/' : `/${name}`, { type, content });
  }
  return assets;
}

function reply(response: ServerResponse, status: number, content = '', type = json) {
  if (response.destroyed || response.headersSent) return;
  response.writeHead(status, {
    'Content-Type': `${type}; charset=utf-8`,
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
    Connection: 'close',
  });
  response.end(content);
}

export async function startPrivatePage(config: PrivatePageConfig, send: Transport = request, now = Date.now,
  readKey: typeof readBearer = readBearer) {
  const directory = resolve(config.directory);
  const info = await lstat(directory);
  requireValid(info.isDirectory() && info.uid === process.getuid!() && (info.mode & 0o7777) === 0o700);
  requireValid(await realpath(directory) === directory);
  const socketPath = join(directory, 'page.sock');
  const launchPath = join(directory, 'launch.url');
  requireValid(Buffer.byteLength(socketPath) < 104);
  const target = parseUpstream(config.upstream);
  const assets = await loadAssets();
  let launch = token();
  let proof = '';
  let expires = now() + launchLifetime;
  let ready = false;
  let ownsLaunch = false;

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const deadline = now() + timeout;
    if (req.rawHeaders.length > maxHeaderCount * 2) return reply(res, 403);
    const requestOrigin = single(req, 'origin');
    if (!ready || single(req, 'host') !== origin.slice(7) ||
        (req.headersDistinct.origin && requestOrigin !== origin)) return reply(res, 403);
    if (req.method === 'GET') {
      const asset = assets.get(req.url ?? '');
      if (!asset || req.headers['transfer-encoding'] || req.headers['content-length']) return reply(res, 404);
      return reply(res, 200, asset.content, asset.type);
    }
    if (req.method !== 'POST' || (req.url !== '/session' && req.url !== '/create')) return reply(res, 404);
    if (requestOrigin !== origin || single(req, 'content-type') !== json ||
        single(req, 'x-private-page') !== '1' || req.headers['content-encoding'] ||
        req.headers['transfer-encoding']) return reply(res, 403);
    const length = Number(single(req, 'content-length'));
    if (!Number.isSafeInteger(length) || length < 2 || length > 12_288) return reply(res, 400);
    const body = await readJson(req, 12_288);
    if (now() >= expires || res.destroyed) return reply(res, 403);
    if (req.url === '/session') {
      if (Object.keys(body).length !== 1 || !matches(body.launch, launch)) return reply(res, 403);
      launch = '';
      await unlink(launchPath);
      ownsLaunch = false;
      proof = token();
      expires = now() + sessionLifetime;
      return reply(res, 200, JSON.stringify({ proof }));
    }
    if (!matches(single(req, 'x-page-proof'), proof)) return reply(res, 403);
    if (Object.keys(body).length !== 1 || !validDestination(body.destinationUrl)) return reply(res, 400);
    // Consume synchronously before any file or upstream I/O. Never restore on error.
    proof = '';
    try {
      const shortUrl = await createLink(target, config.keyFile, body.destinationUrl, send, readKey, () =>
        ready && !res.destroyed && !req.socket.destroyed ? Math.min(deadline, expires) - now() : 0);
      return reply(res, 201, JSON.stringify({ shortUrl }));
    } catch {
      return reply(res, 502);
    }
  }

  const server = createServer({ maxHeaderSize: 8192, headersTimeout: timeout, requestTimeout: timeout,
    connectionsCheckingInterval: 1000 }, (req, res) => {
    const deadline = setTimeout(() => res.destroy(), timeout * 2 + 1000);
    res.once('close', () => clearTimeout(deadline));
    void handle(req, res).catch(() => reply(res, 400));
  });
  server.maxHeadersCount = 0;
  server.maxConnections = 16;
  server.on('clientError', (_error, socket) => socket.destroy());
  server.on('checkContinue', (_req, res) => reply(res, 403));
  server.on('checkExpectation', (_req, res) => reply(res, 403));
  server.on('connect', (_req, socket) => socket.destroy());
  server.on('upgrade', (_req, socket) => socket.destroy());

  async function close() {
    ready = false;
    launch = proof = '';
    if (server.listening) {
      const stopped = new Promise<void>((done) => server.close(() => done()));
      server.closeAllConnections();
      await stopped;
    }
    if (ownsLaunch) {
      ownsLaunch = false;
      await unlink(launchPath);
    }
  }

  // Never remove or replace an existing socket, including a stale one.
  await lstat(socketPath).then(() => { throw new Error(); }, (error: NodeJS.ErrnoException) => {
    requireValid(error.code === 'ENOENT');
  });
  try {
    await new Promise<void>((done, fail) => {
      server.once('error', fail);
      server.listen({ path: socketPath }, () => {
        server.off('error', fail);
        done();
      });
    });
    server.on('error', () => { void close().catch(() => undefined); });
    await chmod(socketPath, 0o600);
    const file = await open(launchPath, 'wx', 0o600);
    ownsLaunch = true;
    try {
      await file.chmod(0o600);
      await file.writeFile(`${origin}/#${launch}\n`);
    } finally {
      await file.close();
    }
    ready = true;
    return { socketPath, launchPath, close };
  } catch {
    await close();
    throw new Error('Private page unavailable.');
  }
}

async function main() {
  process.umask(0o077);
  const { PRIVATE_PAGE_DIR: directory, PRIVATE_PAGE_KEY_FILE: keyFile, PRIVATE_PAGE_UPSTREAM: upstream } = process.env;
  requireValid(directory && keyFile && upstream && process.argv.length === 2);
  const page = await startPrivatePage({ directory, keyFile, upstream });
  const stop = () => { void page.close().catch(() => { process.exitCode = 1; }); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === pathToFileURL(fileURLToPath(import.meta.url)).href) {
  void main().catch(() => { process.exitCode = 1; });
}
