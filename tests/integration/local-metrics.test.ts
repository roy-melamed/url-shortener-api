import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { loadConfig } from '../../src/platform/config.ts';
import {
  InMemoryLocalMetrics,
  LocalMetricReporter,
  type LocalMetricSink,
} from '../../src/platform/local-metrics.ts';
import { RedirectService } from '../../src/redirect/service.ts';
import { buildRuntimeApp } from '../../src/platform/http-runtime.ts';
import { runtimeFixtureEnvironment } from '../helpers/http-runtime-environment.ts';

describe('local HTTP and redirect metric emission', () => {
  it('accepts explicit metrics injection through the real shared runtime', async () => {
    const sink = new InMemoryLocalMetrics();
    const { app } = buildRuntimeApp(
      runtimeFixtureEnvironment(),
      undefined,
      undefined,
      new LocalMetricReporter(sink),
    );
    try {
      expect((await app.inject({ url: '/healthz' })).statusCode).toBe(200);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/v1/links',
            payload: { destinationUrl: 'https://example.invalid/' },
          })
        ).statusCode,
      ).toBe(401);
      const interval = sink.drain(1);
      expect(interval.requests).toBe(2);
      expect(interval.errors).toBe(1);
      expect(interval.routes).toEqual({ '/healthz': 1, '/v1/links': 1 });
    } finally {
      await app.close();
    }
  });
  it('measures actual Fastify completions once with interval rates, bounded labels and trusted redirect outcomes', async () => {
    const sink = new InMemoryLocalMetrics();
    const metrics = new LocalMetricReporter(sink);
    const redirect = new RedirectService({
      store: {
        lookup: async (slug) =>
          slug === 'Fixture'
            ? {
                id: '11111111-1111-4111-8111-111111111111',
                revision: '1',
                expires_at: null,
                disabled: false,
                destination: 'https://example.invalid/',
              }
            : null,
      },
    });
    const app = buildApp({
      config: loadConfig({ DATABASE_URL: 'fixture-only', LOG_LEVEL: 'silent' }),
      redirect,
      metrics,
      instrument: (instance) => {
        instance.get('/failure', async () => {
          throw new Error('private-exception');
        });
      },
    });
    try {
      const secret = 'private-secret-726';
      expect(
        (
          await app.inject({
            url: `/healthz?token=${secret}`,
            headers: { authorization: `Bearer ${secret}`, 'x-request-id': 'private-id' },
          })
        ).statusCode,
      ).toBe(200);
      for (let i = 0; i < 2; i++)
        expect(
          (
            await app.inject({
              url: `/Fixture?token=${secret}`,
              headers: { 'x-forwarded-for': '192.0.2.10' },
            })
          ).statusCode,
        ).toBe(302);
      for (let i = 0; i < 2; i++)
        expect((await app.inject({ url: '/Missing' })).statusCode).toBe(404);
      expect((await app.inject({ url: '/failure' })).statusCode).toBe(500);
      const snapshot = sink.drain(2);
      expect(snapshot.requests).toBe(6);
      expect(snapshot.requestsPerSecond).toBe(3);
      expect(snapshot.errors).toBe(3);
      expect(snapshot.errorsPerSecond).toBe(1.5);
      expect(snapshot.histogram.reduce((total, bucket) => total + bucket.count, 0)).toBe(6);
      expect(snapshot.routes).toEqual({ '/healthz': 1, '/:slug': 4, other: 1 });
      expect(snapshot.redirects).toEqual({
        'active:miss': 1,
        'active:hit': 1,
        'unknown:miss': 1,
        'unknown:hit': 1,
      });
      const series = (route: string, status: string) =>
        snapshot.breakdown.find((item) => item.route === route && item.status === status)!;
      expect(series('/:slug', '3xx').requests).toBe(2);
      expect(series('/:slug', '4xx').requests).toBe(2);
      expect(series('/:slug', '4xx').requestsPerSecond).toBe(1);
      expect(series('other', '5xx').requests).toBe(1);
      expect(series('other', '5xx').requestsPerSecond).toBe(0.5);
      for (const item of snapshot.breakdown)
        expect(item.histogram.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(item.requests);
      expect(JSON.stringify(snapshot)).not.toMatch(
        /private|Fixture|Missing|192\.0\.2\.10|example\.invalid/,
      );
      expect(metrics.failureCount()).toBe(0);
      expect(sink.drain(2).requests).toBe(0);
      expect(sink.drain(2).breakdown).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('rejects async sink types and quarantines a rejected unexpected promise without changing replies', async () => {
    const output = vi.spyOn(process.stdout, 'write');
    // @ts-expect-error Async sinks are not assignable to the synchronous boundary.
    const compileTimeCheck: LocalMetricSink = { observe: async () => {} };
    let calls = 0;
    const broken = {
      observe: () => {
        calls++;
        return Promise.reject(new Error('private-async-error'));
      },
    } as unknown as LocalMetricSink;
    const metrics = new LocalMetricReporter(broken);
    const app = buildApp({
      config: loadConfig({ DATABASE_URL: 'fixture-only', LOG_LEVEL: 'silent' }),
      metrics,
    });
    try {
      void compileTimeCheck;
      const first = await app.inject({ url: '/healthz' });
      const second = await app.inject({ url: '/healthz' });
      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(200);
      expect(first.body + second.body).not.toContain('private-async-error');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(calls).toBe(1);
      expect(metrics.failureCount()).toBe(2);
      expect(output.mock.calls.map(([chunk]) => String(chunk)).join('')).not.toContain(
        'private-async-error',
      );
    } finally {
      await app.close();
      output.mockRestore();
    }
  });

  it('quarantines an unexpected rejecting thenable without retry or error leakage', async () => {
    let calls = 0;
    const sink = {
      observe: () => {
        calls++;
        return {
          then: (_resolve: unknown, reject: (error: Error) => void) =>
            reject(new Error('private-thenable')),
        };
      },
    } as unknown as LocalMetricSink;
    const reporter = new LocalMetricReporter(sink);
    reporter.record('/healthz', 200, 1, undefined);
    reporter.record('/healthz', 200, 1, undefined);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(calls).toBe(1);
    expect(reporter.failureCount()).toBe(2);
  });

  it('preserves exact histogram boundaries, finite status labels, saturation and interval reset', () => {
    const sink = new InMemoryLocalMetrics();
    const reporter = new LocalMetricReporter(sink);
    for (const duration of [
      0, 1, 1.001, 5, 5.001, 25, 25.001, 100, 100.001, 500, 500.001, 1000, 1000.001,
    ])
      reporter.record('/healthz', 404, duration, undefined);
    reporter.record('/healthz', 503, 5, undefined);
    const first = sink.drain(2);
    const client = first.breakdown.find(
      (item) => item.route === '/healthz' && item.status === '4xx',
    )!;
    const server = first.breakdown.find(
      (item) => item.route === '/healthz' && item.status === '5xx',
    )!;
    expect(client.histogram.map((bucket) => bucket.count)).toEqual([2, 2, 2, 2, 2, 2, 1]);
    expect(client.requests).toBe(13);
    expect(client.requestsPerSecond).toBe(6.5);
    expect(server.histogram.map((bucket) => bucket.count)).toEqual([0, 1, 0, 0, 0, 0, 0]);
    expect(server.requestsPerSecond).toBe(0.5);
    expect(sink.drain(1).breakdown).toEqual([]);
    reporter.record('/healthz', 503, 0, undefined);
    const internals = sink as unknown as {
      total: number;
      errors: number;
      histogram: number[];
      routeCounts: Map<string, number>;
      breakdown: Map<string, { requests: number; histogram: number[] }>;
    };
    internals.total = Number.MAX_SAFE_INTEGER - 1;
    internals.errors = Number.MAX_SAFE_INTEGER - 1;
    internals.histogram[0] = Number.MAX_SAFE_INTEGER - 1;
    internals.routeCounts.set('/healthz', Number.MAX_SAFE_INTEGER - 1);
    const cell = internals.breakdown.get('/healthz|5xx')!;
    cell.requests = Number.MAX_SAFE_INTEGER - 1;
    cell.histogram[0] = Number.MAX_SAFE_INTEGER - 1;
    reporter.record('/healthz', 503, 0, undefined);
    reporter.record('/healthz', 503, 0, undefined);
    const saturated = sink.drain(Number.MIN_VALUE);
    expect(saturated.requests).toBe(Number.MAX_SAFE_INTEGER);
    expect(saturated.errors).toBe(Number.MAX_SAFE_INTEGER);
    expect(saturated.routes['/healthz']).toBe(Number.MAX_SAFE_INTEGER);
    expect(saturated.breakdown[0]!.requests).toBe(Number.MAX_SAFE_INTEGER);
    expect(saturated.breakdown[0]!.histogram[0]!.count).toBe(Number.MAX_SAFE_INTEGER);
    expect(Number.isFinite(saturated.requestsPerSecond)).toBe(true);
    expect(Number.isFinite(saturated.breakdown[0]!.requestsPerSecond)).toBe(true);
  });

  it('isolates failing sinks and retains a bounded failure count', async () => {
    const metrics = new LocalMetricReporter({
      observe: () => {
        throw new Error('private-secret');
      },
    });
    const app = buildApp({
      config: loadConfig({ DATABASE_URL: 'fixture-only', LOG_LEVEL: 'silent' }),
      metrics,
    });
    try {
      for (let i = 0; i < 20; i++) {
        const response = await app.inject({ url: '/healthz' });
        expect(response.statusCode).toBe(200);
        expect(response.body).not.toContain('private-secret');
      }
      expect(metrics.failureCount()).toBe(20);
    } finally {
      await app.close();
    }
  });

  it('counts a router-level malformed URL exactly once without retaining it', async () => {
    const sink = new InMemoryLocalMetrics();
    const app = buildApp({
      config: loadConfig({ DATABASE_URL: 'fixture-only', LOG_LEVEL: 'silent' }),
      metrics: new LocalMetricReporter(sink),
    });
    try {
      const response = await app.inject({ url: '/%c0?PRIVATE-query' });
      expect(response.statusCode).toBe(400);
      const result = sink.drain(1);
      expect(result.requests).toBe(1);
      expect(result.errors).toBe(1);
      expect(result.routes).toEqual({ other: 1 });
      expect(result.histogram.reduce((total, bucket) => total + bucket.count, 0)).toBe(1);
      expect(JSON.stringify(result)).not.toMatch(/PRIVATE|%c0/);
    } finally {
      await app.close();
    }
  });

  it('bounds the in-memory accumulator against non-template labels and malformed measurements', () => {
    const sink = new InMemoryLocalMetrics();
    const reporter = new LocalMetricReporter(sink);
    for (let i = 0; i < 1000; i++) reporter.record(`/secret/${i}`, 200, Infinity, undefined);
    sink.observe({ route: '/secret/direct', status: '2xx', durationMs: Infinity });
    expect(() => sink.drain(0)).toThrow('Invalid metrics interval.');
    const result = sink.drain(10);
    expect(result.routes).toEqual({ other: 1001 });
    expect(result.requestsPerSecond).toBe(100.1);
    expect(result.histogram[0]!.count).toBe(1001);
    expect(JSON.stringify(result)).not.toContain('/secret/');
  });
});
