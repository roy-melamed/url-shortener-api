import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { runner } from 'node-pg-migrate';
import { createClient } from 'redis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { AnalyticsRead } from '../../src/analytics/read.ts';
import {
  BoundedClickAggregator,
  createLocalWorkerPool,
} from '../../src/analytics/bounded-aggregate.ts';
import { LocalStreamWorker, type WorkerRedis } from '../../src/analytics/local-stream-worker.ts';
import { ApiKeys } from '../../src/auth/api-keys.ts';
import { BearerAuthentication } from '../../src/auth/bearer-auth.ts';
import { PostgresApiKeyStore } from '../../src/auth/postgres-api-key-store.ts';
import { loadConfig } from '../../src/platform/config.ts';
import { createLogger } from '../../src/platform/logger.ts';
import { InProcessRequestLimiter } from '../../src/platform/request-limiter.ts';
import { ulid } from '../../src/platform/ulid.ts';
import { LocalRedisClickProducer } from '../../src/redirect/redis-producer.ts';
import { PostgresRedirectStore, RedirectService } from '../../src/redirect/service.ts';
import { runtimeFixtureTokens } from '../helpers/http-runtime-environment.ts';

const suite = process.env.TEST_OWNED_JOINT_PG === '1' ? describe : describe.skip;
const schema = `account_fixture_${randomUUID().replaceAll('-', '')}`;
const hex = () => randomUUID().replaceAll('-', '');

function ownedContainer(
  id: string,
  owner: string,
  label: string,
  image: string,
  port: string,
  mount: string,
) {
  if (!/^[a-f0-9]{64}$/.test(id) || !/^[a-f0-9]{32}$/.test(owner))
    throw new Error('Invalid fixture ownership.');
  const docker = (args: string[]) =>
    execFileSync('/usr/bin/docker', ['--host', 'unix:///run/docker.sock', ...args], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: '/tmp/opencode' },
    });
  const [info] = JSON.parse(docker(['inspect', id]));
  const binding = info.NetworkSettings.Ports[`${port}/tcp`];
  const command = info.Config.Cmd as string[];
  const hasPair = (name: string, value: string) =>
    command.some((part, index) => part === name && command[index + 1] === value);
  const hostRedis = port === '6379';
  const configuredPort = Number(process.env.TEST_LOCAL_REDIS_PORT);
  if (
    info.Config.Labels[label] !== owner ||
    info.Config.Image !== image ||
    !info.State.Running ||
    info.Mounts.length !== 0 ||
    !info.HostConfig.Tmpfs?.[mount] ||
    (hostRedis
      ? info.HostConfig.NetworkMode !== 'host' ||
        !hasPair('--bind', '127.0.0.1') ||
        !hasPair('--port', String(configuredPort)) ||
        !docker(['logs', id]).includes('Ready to accept connections')
      : binding?.length !== 1 || binding[0].HostIp !== '127.0.0.1')
  )
    throw new Error('Unowned local fixture.');
  return hostRedis ? configuredPort : Number(binding[0].HostPort);
}

suite('local Redis worker and PostgreSQL joint fixture', () => {
  let pool: Pool;
  let workerPool: Pool;
  let admin: Pool;
  let redisPort: number;
  let namespace: string;
  let stream: string;
  let dead: string;
  let control: ReturnType<typeof createClient>;
  let workerClient: ReturnType<typeof createClient>;
  let worker: LocalStreamWorker;

  beforeAll(async () => {
    execFileSync('/bin/bash', ['scripts/local-fixture-guard.sh']);
    const pgPort = ownedContainer(
      process.env.TEST_LOCAL_PG_CONTAINER ?? '',
      process.env.TEST_LOCAL_PG_OWNER ?? '',
      'url-local-pg',
      'postgres@sha256:0cefaabd882e42bcb2a2f3dc56d3ce4770560ba62fd7f197f1a2e008fd5731ab',
      '5432',
      '/var/lib/postgresql/data',
    );
    redisPort = ownedContainer(
      process.env.TEST_LOCAL_REDIS_CONTAINER ?? '',
      process.env.TEST_LOCAL_REDIS_OWNER ?? '',
      'url-local-fixture',
      'redis@sha256:02419de7eddf55aa5bcf49efb74e88fa8d931b4d77c07eff8a6b2144472b6952',
      '6379',
      '/data',
    );
    const url = new URL(process.env.TEST_ACCOUNT_DATABASE_URL ?? '');
    if (
      url.protocol !== 'postgres:' ||
      url.hostname !== '127.0.0.1' ||
      Number(url.port) !== pgPort ||
      url.pathname !== '/account_auth_test' ||
      url.username !== 'postgres' ||
      url.password ||
      url.search
    )
      throw new Error('Invalid owned PostgreSQL fixture.');
    const databaseUrl = url.toString();
    admin = new Pool({ connectionString: databaseUrl, max: 1 });
    await runner({
      databaseUrl: { connectionString: databaseUrl, options: `-c search_path=${schema},public` },
      dir: 'migrations',
      direction: 'up',
      noLock: true,
      schema,
      createSchema: true,
      migrationsSchema: schema,
      migrationsTable: 'pgmigrations',
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    pool = new Pool({
      connectionString: databaseUrl,
      max: 4,
      options: `-c search_path=${schema},public`,
    });
    workerPool = createLocalWorkerPool(databaseUrl, schema);
  }, 30_000);

  beforeEach(async () => {
    namespace = `fixture:${hex()}`;
    stream = `${namespace}:clicks`;
    dead = `${namespace}:dlq`;
    const options = {
      socket: { host: '127.0.0.1', port: redisPort, reconnectStrategy: false as const },
      disableOfflineQueue: true,
    };
    control = createClient(options);
    workerClient = createClient(options);
    control.on('error', () => {});
    workerClient.on('error', () => {});
    await control.connect();
    await workerClient.connect();
    worker = new LocalStreamWorker({
      redis: workerClient as unknown as WorkerRedis,
      aggregator: new BoundedClickAggregator(workerPool),
      namespace,
      consumerId: hex(),
    });
    await worker.initialize();
  });

  afterEach(async () => {
    worker?.close();
    if (control?.isReady) {
      await control.del([stream, dead]);
      control.destroy();
    }
    if (workerClient?.isOpen) workerClient.destroy();
  });
  afterAll(async () => {
    await workerPool?.end();
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  });

  async function linkFixture() {
    const owner = randomUUID(),
      link = randomUUID(),
      slug = `Joint${hex().slice(0, 12)}`;
    await pool.query('INSERT INTO users (id,email,email_verified_at) VALUES ($1,$2,now())', [
      owner,
      `${owner}@example.invalid`,
    ]);
    await pool.query('INSERT INTO slug_reservations (slug) VALUES ($1)', [slug]);
    await pool.query('INSERT INTO links (id,user_id,slug,destination_url) VALUES ($1,$2,$3,$4)', [
      link,
      owner,
      slug,
      'https://example.invalid/',
    ]);
    return { owner, link, slug };
  }

  it('bounds saturated worker checkout admission until the real driver waiter drains', async () => {
    const f = await linkFixture();
    const held = await workerPool.connect();
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    let begins = 0;
    const tracked = {
      connect: () =>
        workerPool
          .connect()
          .then((client) => ({
            query: (sql: string, values?: unknown[]) => {
              if (sql.startsWith('BEGIN')) begins++;
              return client.query(sql, values);
            },
            release: (error?: Error) => client.release(error),
          }))
          .finally(settle),
    } as unknown as Pick<Pool, 'connect'>;
    const aggregator = new BoundedClickAggregator(tracked, {
      totalMs: 150,
      checkoutMs: 100,
      statementMs: 1000,
      lockMs: 250,
      idleTransactionMs: 1000,
    });
    const event = {
      eventId: ulid(),
      linkId: f.link,
      day: new Date().toISOString().slice(0, 10),
      referrerHost: '(direct)',
      countryCode: 'ZZ',
    };
    let acknowledgements = 0;
    try {
      await expect(
        aggregator.aggregate([event]).then(() => {
          acknowledgements++;
        }),
      ).rejects.toMatchObject({ name: 'BatchDeadlineError' });
      expect(workerPool.waitingCount).toBe(1);
      await expect(aggregator.aggregate([event])).rejects.toThrow('Analytics worker busy.');
      expect(workerPool.waitingCount).toBe(1);
      await settled;
      expect(workerPool.waitingCount).toBe(0);
      expect(begins).toBe(0);
      expect(acknowledgements).toBe(0);
    } finally {
      held.release();
    }
    expect(await new BoundedClickAggregator(workerPool).aggregate([event])).toEqual({
      accepted: 1,
      duplicates: 0,
      orphaned: 0,
    });
  }, 10_000);

  it('serves redirect, appends, commits and owner-reads once even after replay', async () => {
    const f = await linkFixture();
    const producer = new LocalRedisClickProducer({ port: redisPort, stream });
    const appends: Promise<void>[] = [];
    const redirect = new RedirectService({
      store: new PostgresRedirectStore(pool),
      producer: {
        enqueue(message) {
          const result = producer.enqueue(message);
          appends.push(result);
          return result;
        },
      },
    });
    const apiKeys = new ApiKeys(new PostgresApiKeyStore(pool));
    const authentication = new BearerAuthentication({
      apiKeys,
      accessTokens: runtimeFixtureTokens,
    });
    const app = buildApp({
      config: loadConfig({ DATABASE_URL: 'fixture-only', LOG_LEVEL: 'silent' }),
      redirect,
      analytics: new AnalyticsRead(pool),
      bearerAuth: { authentication, apiKeys },
      requestLimiter: new InProcessRequestLimiter(),
    });
    try {
      const response = await app.inject({
        url: `/${f.slug}`,
        headers: { referer: 'https://www.example.invalid/private?secret=x' },
      });
      expect(response.statusCode).toBe(302);
      expect(response.headers['cache-control']).toBe('no-store');
      await Promise.all(appends);
      expect(
        (await pool.query('SELECT click_count::text AS n FROM links WHERE id=$1', [f.link])).rows,
      ).toEqual([{ n: '0' }]);
      const original = await control.xRange(stream, '-', '+');
      expect(original).toHaveLength(1);
      expect(original[0]!.message).toMatchObject({
        linkId: f.link,
        referrerHost: 'example.invalid',
        countryCode: 'ZZ',
      });
      await worker.poll();
      expect(worker.metrics).toMatchObject({ accepted: 1, acked: 1 });
      const headers = {
        authorization: `Bearer ${await runtimeFixtureTokens.issue(f.owner, new Date())}`,
      };
      const analytics = await app.inject({ url: `/v1/links/${f.link}/analytics`, headers });
      expect(analytics.statusCode).toBe(200);
      expect(analytics.json()).toEqual({
        totalClicks: '1',
        referrerBreakdown: [{ referrerHost: 'example.invalid', count: '1' }],
        countryBreakdown: [{ country: null, label: 'unknown', count: '1' }],
      });
      await control.xAdd(stream, '*', { ...original[0]!.message });
      await worker.poll();
      expect(worker.metrics).toMatchObject({ accepted: 1, duplicates: 1, acked: 2 });
      expect(
        (await pool.query('SELECT click_count::text AS n FROM links WHERE id=$1', [f.link])).rows,
      ).toEqual([{ n: '1' }]);
    } finally {
      await app.close();
    }
  }, 15_000);

  it('real GET/HEAD enqueue only minimized fields; inactive responses and logs stay private', async () => {
    const active = await linkFixture();
    const disabled = await linkFixture();
    const expired = await linkFixture();
    await pool.query('UPDATE links SET disabled_at=now() WHERE id=$1', [disabled.link]);
    await pool.query("UPDATE links SET expires_at=now()-interval '1 hour' WHERE id=$1", [
      expired.link,
    ]);
    const producer = new LocalRedisClickProducer({ port: redisPort, stream });
    const pending: Promise<void>[] = [];
    const lines: string[] = [];
    const config = loadConfig({ DATABASE_URL: 'fixture-only', LOG_LEVEL: 'info' });
    const logger = createLogger(config, {
      destination: {
        write(chunk: string) {
          lines.push(chunk);
        },
      },
    });
    const app = buildApp({
      config,
      logger,
      redirect: new RedirectService({
        store: new PostgresRedirectStore(pool),
        producer: {
          enqueue(message) {
            const task = producer.enqueue(message);
            pending.push(task);
            return task;
          },
        },
      }),
    });
    try {
      const base = await app.listen({ host: '127.0.0.1', port: 0 });
      expect(new URL(base).hostname).toBe('127.0.0.1');
      const request = (slug: string, method: 'GET' | 'HEAD' = 'GET') =>
        fetch(`${base}/${slug}`, {
          method,
          redirect: 'manual',
          headers: {
            connection: 'close',
            'x-forwarded-for': '192.0.2.65',
            referer: 'https://www.example.invalid/private?secret=fixture-secret',
          },
        });
      for (const method of ['GET', 'HEAD'] as const) {
        const response = await request(active.slug, method);
        expect(response.status).toBe(302);
        expect(response.headers.get('cache-control')).toBe('no-store');
      }
      expect((await request(disabled.slug)).status).toBe(404);
      expect((await request(expired.slug)).status).toBe(410);
      expect((await request('UnknownSynthetic')).status).toBe(404);
      await Promise.all(pending);
      const events = await control.xRange(stream, '-', '+');
      expect(events).toHaveLength(2);
      expect(events[0]!.message.eventId).not.toBe(events[1]!.message.eventId);
      for (const event of events) {
        expect(Object.keys(event.message).sort()).toEqual([
          'countryCode',
          'day',
          'eventId',
          'linkId',
          'referrerHost',
        ]);
        expect(event.message).toMatchObject({
          linkId: active.link,
          referrerHost: 'example.invalid',
          countryCode: 'ZZ',
        });
      }
      expect(
        (await pool.query('SELECT click_count::text AS n FROM links WHERE id=$1', [active.link]))
          .rows,
      ).toEqual([{ n: '0' }]);
      await worker.poll();
      const stored: unknown[] = [];
      for (const table of [
        'click_buckets_daily',
        'referrer_buckets_daily',
        'country_buckets_daily',
        'referrer_totals',
        'country_totals',
      ]) {
        stored.push(
          (await pool.query(`SELECT * FROM ${table} WHERE link_id=$1`, [active.link])).rows,
        );
      }
      stored.push(
        (
          await pool.query(
            'SELECT event_id FROM click_event_dedup WHERE event_id=ANY($1::text[])',
            [events.map((entry) => entry.message.eventId)],
          )
        ).rows,
      );
      for (const forbidden of [
        '192.0.2.65',
        'fixture-secret',
        '/private',
        'https://www.example.invalid',
      ])
        expect(JSON.stringify(events) + JSON.stringify(stored) + lines.join('')).not.toContain(
          forbidden,
        );
    } finally {
      await app.close();
    }
  }, 15_000);

  it('keeps a redirect successful on fixture-only noeviction backpressure and recovers', async () => {
    const f = await linkFixture();
    const producer = new LocalRedisClickProducer({ port: redisPort, stream });
    const pending: Promise<void>[] = [];
    let failed = 0;
    const app = buildApp({
      config: loadConfig({ DATABASE_URL: 'fixture-only', LOG_LEVEL: 'silent' }),
      redirect: new RedirectService({
        store: new PostgresRedirectStore(pool),
        producer: {
          enqueue(message) {
            const task = producer.enqueue(message);
            pending.push(task);
            return task;
          },
        },
        onEmissionFailure: () => {
          failed++;
        },
      }),
    });
    try {
      // A run-owned instance only; no fill loop, shared Redis, or external endpoint.
      await control.sendCommand(['CONFIG', 'SET', 'maxmemory', '1']);
      const first = await app.inject({ url: `/${f.slug}` });
      expect(first.statusCode).toBe(302);
      expect(first.headers['cache-control']).toBe('no-store');
      await Promise.allSettled(pending);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(producer.metrics).toEqual({ confirmed: 0, failed: 1 });
      expect(failed).toBe(1);
      expect(await control.xLen(stream)).toBe(0);
      await control.sendCommand(['CONFIG', 'SET', 'maxmemory', '67108864']);
      const second = await app.inject({ url: `/${f.slug}` });
      expect(second.statusCode).toBe(302);
      await Promise.allSettled(pending);
      expect(producer.metrics).toEqual({ confirmed: 1, failed: 1 });
      expect(await control.xLen(stream)).toBe(1);
    } finally {
      await control.sendCommand(['CONFIG', 'SET', 'maxmemory', '67108864']);
      await app.close();
    }
  }, 15_000);

  it('does not wait for a paused fixture Redis and does not blindly retry an ambiguous append', async () => {
    const f = await linkFixture();
    const producer = new LocalRedisClickProducer({ port: redisPort, stream });
    const pending: Promise<void>[] = [];
    let failures = 0;
    const app = buildApp({
      config: loadConfig({ DATABASE_URL: 'fixture-only', LOG_LEVEL: 'silent' }),
      redirect: new RedirectService({
        store: new PostgresRedirectStore(pool),
        producer: {
          enqueue(message) {
            const task = producer.enqueue(message);
            pending.push(task);
            return task;
          },
        },
        onEmissionFailure: () => {
          failures++;
        },
      }),
    });
    try {
      await control.sendCommand(['CLIENT', 'PAUSE', '1500', 'WRITE']);
      const first = await app.inject({ url: `/${f.slug}` });
      expect(first.statusCode).toBe(302);
      expect(first.headers['cache-control']).toBe('no-store');
      await Promise.allSettled(pending);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(producer.metrics).toEqual({ confirmed: 0, failed: 1 });
      expect(failures).toBe(1);
      expect(pending).toHaveLength(1);
    } finally {
      await control.sendCommand(['CLIENT', 'UNPAUSE']);
      await app.close();
    }
  }, 10_000);

  it('passes at most 100 entries to aggregation and leaves the remainder unread', async () => {
    const f = await linkFixture();
    const event = {
      eventId: ulid(),
      linkId: f.link,
      day: new Date().toISOString().slice(0, 10),
      referrerHost: '(direct)',
      countryCode: 'ZZ',
    };
    for (let i = 0; i < 101; i++) await control.xAdd(stream, '*', event);
    await worker.poll();
    expect(worker.metrics).toMatchObject({ accepted: 1, duplicates: 99, acked: 100 });
    expect(await control.xLen(stream)).toBe(1);
    await worker.poll();
    expect(worker.metrics).toMatchObject({ accepted: 1, duplicates: 100, acked: 101 });
    expect(
      (await pool.query('SELECT click_count::text AS n FROM links WHERE id=$1', [f.link])).rows,
    ).toEqual([{ n: '1' }]);
  }, 15_000);

  it('keeps a failed DLQ write pending and then terminalizes only minimized metadata', async () => {
    await control.set(dead, 'fixture-blocked');
    const id = await control.sendCommand(['XADD', stream, '*', 'unexpected', 'synthetic-private']);
    await expect(worker.poll()).rejects.toThrow();
    const pending = await control.sendCommand([
      'XPENDING',
      stream,
      'analytics',
      String(id),
      String(id),
      '1',
    ]);
    expect(pending).toHaveLength(1);
    await control.del(dead);
    await control.sendCommand([
      'XCLAIM',
      stream,
      'analytics',
      'fixture-interrupted',
      '0',
      String(id),
      'IDLE',
      '60000',
    ]);
    await worker.poll();
    expect(worker.metrics.terminal).toBe(1);
    const records = await control.xRange(dead, '-', '+');
    expect(records).toHaveLength(1);
    expect(records[0]!.message).toMatchObject({
      sourceId: id,
      reason: 'malformed',
      deliveries: '3',
    });
    expect(JSON.stringify(records)).not.toContain('synthetic-private');
    expect(await control.xLen(stream)).toBe(0);
  });

  it('terminalizes a newly appended event whose original ULID is 48 hours old', async () => {
    const f = await linkFixture();
    const producer = new LocalRedisClickProducer({ port: redisPort, stream });
    await producer.enqueue({
      eventId: ulid(Date.now() - 48 * 60 * 60 * 1000),
      linkId: f.link,
      day: new Date().toISOString().slice(0, 10),
      referrerHost: '(direct)',
      countryCode: 'ZZ',
    });
    await worker.poll();
    expect(worker.metrics.terminal).toBe(1);
    expect((await control.xRange(dead, '-', '+'))[0]!.message.reason).toBe('expired');
    expect(
      (await pool.query('SELECT click_count::text AS n FROM links WHERE id=$1', [f.link])).rows,
    ).toEqual([{ n: '0' }]);
  });

  it('keeps rollback pending, reclaims the original identity and counts only after commit', async () => {
    const f = await linkFixture();
    const producer = new LocalRedisClickProducer({ port: redisPort, stream });
    await producer.enqueue({
      eventId: ulid(),
      linkId: f.link,
      day: new Date().toISOString().slice(0, 10),
      referrerHost: '(direct)',
      countryCode: 'ZZ',
    });
    const source = (await control.xRange(stream, '-', '+'))[0]!;
    const lock = await pool.connect();
    try {
      await lock.query('BEGIN');
      await lock.query('SELECT id FROM links WHERE id=$1 FOR UPDATE', [f.link]);
      await expect(worker.poll()).rejects.toMatchObject({ code: '55P03' });
      expect(
        await control.sendCommand(['XPENDING', stream, 'analytics', source.id, source.id, '1']),
      ).toHaveLength(1);
      expect(worker.metrics.acked).toBe(0);
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
    await control.sendCommand([
      'XCLAIM',
      stream,
      'analytics',
      'fixture-interrupted',
      '0',
      source.id,
      'IDLE',
      '60000',
    ]);
    await worker.poll();
    expect(worker.metrics).toMatchObject({ accepted: 1, acked: 1 });
    expect(
      (await pool.query('SELECT click_count::text AS n FROM links WHERE id=$1', [f.link])).rows,
    ).toEqual([{ n: '1' }]);
    expect(await control.xLen(stream)).toBe(0);
  }, 15_000);

  it('fences a lost post-commit claim and redelivery deduplicates before ACK', async () => {
    const f = await linkFixture();
    const producer = new LocalRedisClickProducer({ port: redisPort, stream });
    await producer.enqueue({
      eventId: ulid(),
      linkId: f.link,
      day: new Date().toISOString().slice(0, 10),
      referrerHost: '(direct)',
      countryCode: 'ZZ',
    });
    const source = (await control.xRange(stream, '-', '+'))[0]!;
    worker.close();
    workerClient = createClient({
      socket: { host: '127.0.0.1', port: redisPort, reconnectStrategy: false },
      disableOfflineQueue: true,
    });
    workerClient.on('error', () => {});
    await workerClient.connect();
    let moved = false;
    const fencedRedis: WorkerRedis = {
      get isReady() {
        return workerClient.isReady;
      },
      destroy: () => workerClient.destroy(),
      sendCommand: async (args) => {
        if (args[0] === 'EVAL' && !moved) {
          moved = true;
          await control.sendCommand([
            'XCLAIM',
            stream,
            'analytics',
            'fixture-new-owner',
            '0',
            source.id,
            'IDLE',
            '60000',
          ]);
        }
        return workerClient.sendCommand(args);
      },
    };
    worker = new LocalStreamWorker({
      redis: fencedRedis,
      aggregator: new BoundedClickAggregator(workerPool),
      namespace,
      consumerId: hex(),
    });
    await worker.initialize();
    await worker.poll();
    expect(worker.metrics).toMatchObject({ accepted: 1, acked: 0 });
    expect(
      await control.sendCommand(['XPENDING', stream, 'analytics', source.id, source.id, '1']),
    ).toHaveLength(1);
    expect(
      (await pool.query('SELECT click_count::text AS n FROM links WHERE id=$1', [f.link])).rows,
    ).toEqual([{ n: '1' }]);
    await worker.poll();
    expect(worker.metrics).toMatchObject({ accepted: 1, duplicates: 1, acked: 1 });
    expect(
      (await pool.query('SELECT click_count::text AS n FROM links WHERE id=$1', [f.link])).rows,
    ).toEqual([{ n: '1' }]);
    expect(await control.xLen(stream)).toBe(0);
  }, 15_000);

  it('also fences a changed delivery generation when the consumer name is unchanged', async () => {
    const f = await linkFixture();
    await new LocalRedisClickProducer({ port: redisPort, stream }).enqueue({
      eventId: ulid(),
      linkId: f.link,
      day: new Date().toISOString().slice(0, 10),
      referrerHost: '(direct)',
      countryCode: 'ZZ',
    });
    const source = (await control.xRange(stream, '-', '+'))[0]!;
    worker.close();
    workerClient = createClient({
      socket: { host: '127.0.0.1', port: redisPort, reconnectStrategy: false },
      disableOfflineQueue: true,
    });
    workerClient.on('error', () => {});
    await workerClient.connect();
    const consumerId = hex();
    let changed = false;
    const fencedRedis: WorkerRedis = {
      get isReady() {
        return workerClient.isReady;
      },
      destroy: () => workerClient.destroy(),
      sendCommand: async (args) => {
        if (args[0] === 'EVAL' && !changed) {
          changed = true;
          await control.sendCommand([
            'XCLAIM',
            stream,
            'analytics',
            `${namespace}:worker:${consumerId}`,
            '0',
            source.id,
            'IDLE',
            '60000',
          ]);
        }
        return workerClient.sendCommand(args);
      },
    };
    worker = new LocalStreamWorker({
      redis: fencedRedis,
      aggregator: new BoundedClickAggregator(workerPool),
      namespace,
      consumerId,
    });
    await worker.initialize();
    await worker.poll();
    expect(worker.metrics).toMatchObject({ accepted: 1, acked: 0 });
    expect(await control.xLen(stream)).toBe(1);
    await worker.poll();
    expect(worker.metrics).toMatchObject({ accepted: 1, duplicates: 1, acked: 1 });
    expect(
      (await pool.query('SELECT click_count::text AS n FROM links WHERE id=$1', [f.link])).rows,
    ).toEqual([{ n: '1' }]);
  }, 15_000);

  it('terminalizes exhausted deliveries without starting aggregation', async () => {
    const f = await linkFixture();
    const producer = new LocalRedisClickProducer({ port: redisPort, stream });
    await producer.enqueue({
      eventId: ulid(),
      linkId: f.link,
      day: new Date().toISOString().slice(0, 10),
      referrerHost: '(direct)',
      countryCode: 'ZZ',
    });
    const source = (await control.xRange(stream, '-', '+'))[0]!;
    await control.sendCommand([
      'XREADGROUP',
      'GROUP',
      'analytics',
      'fixture-crashed',
      'COUNT',
      '1',
      'STREAMS',
      stream,
      '>',
    ]);
    for (let i = 0; i < 3; i++)
      await control.sendCommand([
        'XCLAIM',
        stream,
        'analytics',
        'fixture-crashed',
        '0',
        source.id,
        'IDLE',
        '60000',
      ]);
    await worker.poll();
    expect(worker.metrics).toMatchObject({
      accepted: 0,
      duplicates: 0,
      orphaned: 0,
      terminal: 1,
      acked: 0,
    });
    expect((await control.xRange(dead, '-', '+'))[0]!.message.reason).toBe('exhausted');
    expect(
      (await pool.query('SELECT click_count::text AS n FROM links WHERE id=$1', [f.link])).rows,
    ).toEqual([{ n: '0' }]);
  });

  it('cleans only aged terminal metadata and never trims pending or unread source entries', async () => {
    const old = Date.now() - 48 * 60 * 60 * 1000 - 1000;
    await control.sendCommand(['XADD', dead, `${old}-0`, 'reason', 'expired']);
    await control.sendCommand(['XADD', dead, '*', 'reason', 'malformed']);
    await control.sendCommand(['XADD', stream, '*', 'synthetic', 'pending']);
    await control.sendCommand(['XADD', stream, '*', 'synthetic', 'unread']);
    await control.sendCommand([
      'XREADGROUP',
      'GROUP',
      'analytics',
      'fixture-crashed',
      'COUNT',
      '1',
      'STREAMS',
      stream,
      '>',
    ]);
    expect(await worker.cleanupTerminal()).toBe(1);
    expect(await control.xLen(dead)).toBe(1);
    expect(await control.xLen(stream)).toBe(2);
    const summary = await control.sendCommand(['XPENDING', stream, 'analytics']);
    expect((summary as unknown as unknown[])[0]).toBe(1);
  });

  it('isolates malformed entries while counting valid messages in the same batch', async () => {
    const f = await linkFixture();
    await control.sendCommand(['XADD', stream, '*', 'synthetic', 'invalid']);
    await new LocalRedisClickProducer({ port: redisPort, stream }).enqueue({
      eventId: ulid(),
      linkId: f.link,
      day: new Date().toISOString().slice(0, 10),
      referrerHost: '(direct)',
      countryCode: 'ZZ',
    });
    await worker.poll();
    expect(worker.metrics).toMatchObject({ accepted: 1, terminal: 1, acked: 1 });
    expect((await control.xRange(dead, '-', '+'))[0]!.message.reason).toBe('malformed');
    expect(
      (await pool.query('SELECT click_count::text AS n FROM links WHERE id=$1', [f.link])).rows,
    ).toEqual([{ n: '1' }]);
  });

  it('records a deleted-link event as an orphan without restoring a link or touching the control', async () => {
    const f = await linkFixture();
    const controlLink = await linkFixture();
    const eventId = ulid();
    await new LocalRedisClickProducer({ port: redisPort, stream }).enqueue({
      eventId,
      linkId: f.link,
      day: new Date().toISOString().slice(0, 10),
      referrerHost: '(direct)',
      countryCode: 'ZZ',
    });
    await pool.query('DELETE FROM links WHERE id=$1', [f.link]);
    await worker.poll();
    expect(worker.metrics).toMatchObject({ accepted: 0, orphaned: 1, acked: 1 });
    expect((await pool.query('SELECT id FROM links WHERE id=$1', [f.link])).rows).toEqual([]);
    expect(
      (await pool.query('SELECT slug FROM slug_reservations WHERE slug=$1', [f.slug])).rows,
    ).toEqual([{ slug: f.slug }]);
    expect(
      (await pool.query('SELECT event_id FROM click_event_dedup WHERE event_id=$1', [eventId]))
        .rows,
    ).toEqual([{ event_id: eventId }]);
    expect(
      (await pool.query('SELECT click_count::text AS n FROM links WHERE id=$1', [controlLink.link]))
        .rows,
    ).toEqual([{ n: '0' }]);
  });

  it('rechecks the original age on reclaimed work before aggregation', async () => {
    const f = await linkFixture();
    await new LocalRedisClickProducer({ port: redisPort, stream }).enqueue({
      eventId: ulid(),
      linkId: f.link,
      day: new Date().toISOString().slice(0, 10),
      referrerHost: '(direct)',
      countryCode: 'ZZ',
    });
    const source = (await control.xRange(stream, '-', '+'))[0]!;
    await control.sendCommand([
      'XREADGROUP',
      'GROUP',
      'analytics',
      'fixture-crashed',
      'COUNT',
      '1',
      'STREAMS',
      stream,
      '>',
    ]);
    await control.sendCommand([
      'XCLAIM',
      stream,
      'analytics',
      'fixture-crashed',
      '0',
      source.id,
      'IDLE',
      '60000',
    ]);
    worker.close();
    workerClient = createClient({
      socket: { host: '127.0.0.1', port: redisPort, reconnectStrategy: false },
      disableOfflineQueue: true,
    });
    workerClient.on('error', () => {});
    await workerClient.connect();
    const now = Date.now() + 48 * 60 * 60 * 1000;
    worker = new LocalStreamWorker({
      redis: workerClient as unknown as WorkerRedis,
      aggregator: new BoundedClickAggregator(workerPool),
      namespace,
      consumerId: hex(),
      now: () => now,
    });
    await worker.initialize();
    await worker.poll();
    expect(worker.metrics).toMatchObject({ accepted: 0, terminal: 1, acked: 0 });
    expect((await control.xRange(dead, '-', '+'))[0]!.message.reason).toBe('expired');
    expect(
      (await pool.query('SELECT click_count::text AS n FROM links WHERE id=$1', [f.link])).rows,
    ).toEqual([{ n: '0' }]);
  });

  it('recovers an interrupted post-commit pre-ACK delivery without a second count', async () => {
    const f = await linkFixture();
    await new LocalRedisClickProducer({ port: redisPort, stream }).enqueue({
      eventId: ulid(),
      linkId: f.link,
      day: new Date().toISOString().slice(0, 10),
      referrerHost: '(direct)',
      countryCode: 'ZZ',
    });
    const source = (await control.xRange(stream, '-', '+'))[0]!;
    worker.close();
    workerClient = createClient({
      socket: { host: '127.0.0.1', port: redisPort, reconnectStrategy: false },
      disableOfflineQueue: true,
    });
    workerClient.on('error', () => {});
    await workerClient.connect();
    const interrupted: WorkerRedis = {
      get isReady() {
        return workerClient.isReady;
      },
      destroy: () => workerClient.destroy(),
      sendCommand: (args) => {
        if (args[0] === 'EVAL') return Promise.reject(new Error('Synthetic ACK interruption.'));
        return workerClient.sendCommand(args);
      },
    };
    worker = new LocalStreamWorker({
      redis: interrupted,
      aggregator: new BoundedClickAggregator(workerPool),
      namespace,
      consumerId: hex(),
    });
    await worker.initialize();
    await expect(worker.poll()).rejects.toThrow('Synthetic ACK interruption.');
    expect(
      (await pool.query('SELECT click_count::text AS n FROM links WHERE id=$1', [f.link])).rows,
    ).toEqual([{ n: '1' }]);
    expect(
      await control.sendCommand(['XPENDING', stream, 'analytics', source.id, source.id, '1']),
    ).toHaveLength(1);
    worker.close();
    await control.sendCommand([
      'XCLAIM',
      stream,
      'analytics',
      'fixture-crashed',
      '0',
      source.id,
      'IDLE',
      '60000',
    ]);
    workerClient = createClient({
      socket: { host: '127.0.0.1', port: redisPort, reconnectStrategy: false },
      disableOfflineQueue: true,
    });
    workerClient.on('error', () => {});
    await workerClient.connect();
    worker = new LocalStreamWorker({
      redis: workerClient as unknown as WorkerRedis,
      aggregator: new BoundedClickAggregator(workerPool),
      namespace,
      consumerId: hex(),
    });
    await worker.initialize();
    await worker.poll();
    expect(worker.metrics).toMatchObject({ accepted: 0, duplicates: 1, acked: 1 });
    expect(
      (await pool.query('SELECT click_count::text AS n FROM links WHERE id=$1', [f.link])).rows,
    ).toEqual([{ n: '1' }]);
  }, 15_000);

  it('leaves Redis pending when a real commit reply is withheld past the database deadline', async () => {
    const f = await linkFixture();
    await new LocalRedisClickProducer({ port: redisPort, stream }).enqueue({
      eventId: ulid(),
      linkId: f.link,
      day: new Date().toISOString().slice(0, 10),
      referrerHost: '(direct)',
      countryCode: 'ZZ',
    });
    const source = (await control.xRange(stream, '-', '+'))[0]!;
    let signalCommit!: () => void;
    let releaseReply!: () => void;
    const committed = new Promise<void>((resolve) => {
      signalCommit = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseReply = resolve;
    });
    const trackedPool = {
      connect: async () => {
        const client = await workerPool.connect();
        return {
          query: async (sql: string, values?: unknown[]) => {
            const result = await client.query(sql, values);
            if (sql === 'COMMIT') {
              signalCommit();
              await gate;
            }
            return result;
          },
          release: (error?: Error) => client.release(error),
        };
      },
    } as unknown as Pick<Pool, 'connect'>;
    worker.close();
    workerClient = createClient({
      socket: { host: '127.0.0.1', port: redisPort, reconnectStrategy: false },
      disableOfflineQueue: true,
    });
    workerClient.on('error', () => {});
    await workerClient.connect();
    worker = new LocalStreamWorker({
      redis: workerClient as unknown as WorkerRedis,
      aggregator: new BoundedClickAggregator(trackedPool, {
        totalMs: 1000,
        checkoutMs: 500,
        statementMs: 500,
        lockMs: 250,
        idleTransactionMs: 1000,
      }),
      namespace,
      consumerId: hex(),
    });
    await worker.initialize();
    const attempt = worker.poll();
    try {
      await committed;
      await expect(attempt).rejects.toMatchObject({ name: 'BatchDeadlineError' });
    } finally {
      releaseReply();
    }
    expect(worker.metrics.acked).toBe(0);
    expect(
      await control.sendCommand(['XPENDING', stream, 'analytics', source.id, source.id, '1']),
    ).toHaveLength(1);
    expect(
      (await pool.query('SELECT click_count::text AS n FROM links WHERE id=$1', [f.link])).rows,
    ).toEqual([{ n: '1' }]);
    await control.sendCommand([
      'XCLAIM',
      stream,
      'analytics',
      'fixture-crashed',
      '0',
      source.id,
      'IDLE',
      '60000',
    ]);
    worker.close();
    workerClient = createClient({
      socket: { host: '127.0.0.1', port: redisPort, reconnectStrategy: false },
      disableOfflineQueue: true,
    });
    workerClient.on('error', () => {});
    await workerClient.connect();
    worker = new LocalStreamWorker({
      redis: workerClient as unknown as WorkerRedis,
      aggregator: new BoundedClickAggregator(workerPool),
      namespace,
      consumerId: hex(),
    });
    await worker.initialize();
    await worker.poll();
    expect(worker.metrics).toMatchObject({ accepted: 0, duplicates: 1, acked: 1 });
    expect(
      (await pool.query('SELECT click_count::text AS n FROM links WHERE id=$1', [f.link])).rows,
    ).toEqual([{ n: '1' }]);
  }, 15_000);

  it('does not write a terminal record when the pending claim has changed owners', async () => {
    const source = await control.sendCommand(['XADD', stream, '*', 'synthetic', 'invalid']);
    worker.close();
    workerClient = createClient({
      socket: { host: '127.0.0.1', port: redisPort, reconnectStrategy: false },
      disableOfflineQueue: true,
    });
    workerClient.on('error', () => {});
    await workerClient.connect();
    let moved = false;
    const fencedRedis: WorkerRedis = {
      get isReady() {
        return workerClient.isReady;
      },
      destroy: () => workerClient.destroy(),
      sendCommand: async (args) => {
        if (args[0] === 'EVAL' && !moved) {
          moved = true;
          await control.sendCommand([
            'XCLAIM',
            stream,
            'analytics',
            'fixture-new-owner',
            '0',
            String(source),
            'IDLE',
            '60000',
          ]);
        }
        return workerClient.sendCommand(args);
      },
    };
    worker = new LocalStreamWorker({
      redis: fencedRedis,
      aggregator: new BoundedClickAggregator(workerPool),
      namespace,
      consumerId: hex(),
    });
    await worker.initialize();
    await worker.poll();
    expect(worker.metrics.terminal).toBe(0);
    expect(await control.xLen(stream)).toBe(1);
    expect(await control.xLen(dead)).toBe(0);
    await worker.poll();
    expect(worker.metrics.terminal).toBe(1);
    expect((await control.xRange(dead, '-', '+'))[0]!.message.sourceId).toBe(source);
  });
});
