import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { loadConfig } from '../../src/platform/config.ts';
import { InMemoryLocalMetrics, LocalMetricReporter } from '../../src/platform/local-metrics.ts';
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
      expect(JSON.stringify(snapshot)).not.toMatch(
        /private|Fixture|Missing|192\.0\.2\.10|example\.invalid/,
      );
      expect(metrics.failureCount()).toBe(0);
      expect(sink.drain(2).requests).toBe(0);
    } finally {
      await app.close();
    }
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
