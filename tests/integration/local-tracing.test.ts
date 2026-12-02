import { ROOT_CONTEXT, trace, SpanStatusCode, type Tracer } from '@opentelemetry/api';
import { TracerProvider, type ReadableSpan, type SpanProcessor } from '@opentelemetry/sdk-trace';
import { emptyResource } from '@opentelemetry/resources';
import type { Pool, PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { loadConfig } from '../../src/platform/config.ts';
import { LocalTracing } from '../../src/platform/local-tracing.ts';
import { DatabaseReadiness } from '../../src/platform/readiness.ts';
import { buildRuntimeApp } from '../../src/platform/http-runtime.ts';
import { runtimeFixtureEnvironment } from '../helpers/http-runtime-environment.ts';
import { createLogger } from '../../src/platform/logger.ts';
import { LocalMetricReporter } from '../../src/platform/local-metrics.ts';

function collector(cap: number) {
  const spans: ReadableSpan[] = [];
  const endCalls = new Map<string, number>();
  let dropped = 0;
  const processor: SpanProcessor = {
    onStart() {},
    onEnd(span) {
      if (spans.length < cap) spans.push(span);
      else dropped++;
    },
    forceFlush: async () => {},
    shutdown: async () => {},
  };
  const provider = new TracerProvider({ resource: emptyResource(), spanProcessors: [processor] });
  const real = provider.getTracer('local-fixture');
  const wrapped = {
    startSpan: (...args: Parameters<Tracer['startSpan']>) => {
      const span = real.startSpan(...args);
      const original = span.end.bind(span);
      span.end = (...endArgs: Parameters<typeof span.end>) => {
        const id = span.spanContext().spanId;
        endCalls.set(id, (endCalls.get(id) ?? 0) + 1);
        original(...endArgs);
      };
      return span;
    },
  } as unknown as Tracer;
  const tracer = new LocalTracing(wrapped, ROOT_CONTEXT, trace.setSpan);
  return { spans, provider, tracer, endCalls, dropped: () => dropped };
}
const config = () => loadConfig({ DATABASE_URL: 'fixture-only', LOG_LEVEL: 'silent' });
const stamp = (value: [number, number]) => BigInt(value[0]) * 1_000_000_000n + BigInt(value[1]);

describe('local injected OpenTelemetry spans', () => {
  it('ends on synthetic premature close without producing a completion, and finish stays idempotent', async () => {
    const capture = collector(4);
    const lines: string[] = [];
    const observe = vi.fn(() => undefined);
    const cfg = config();
    const logger = createLogger(cfg, {
      destination: {
        write: (line: string) => {
          lines.push(line);
        },
      },
    });
    const app = buildApp({
      config: cfg,
      logger,
      tracing: capture.tracer,
      metrics: new LocalMetricReporter({ observe }),
    });
    app.get('/synthetic-close', async (_request, reply) => {
      reply.raw.emit('close');
      await new Promise(() => {});
    });
    try {
      await expect(app.inject({ url: '/synthetic-close?secret=private' })).rejects.toThrow(
        'response destroyed before completion',
      );
      expect(capture.spans).toHaveLength(1);
      expect([...capture.endCalls.values()]).toEqual([1]);
      expect(capture.spans[0]!.status.code).toBe(SpanStatusCode.ERROR);
      expect(capture.spans[0]!.attributes).toEqual({
        'http.route': 'other',
        'http.method': 'GET',
        'http.status_class': 'other',
      });
      expect(lines).toHaveLength(0);
      expect(observe).not.toHaveBeenCalled();
      expect(lines.join('')).not.toMatch(/secret|private/);
      const normal = await app.inject({ url: '/healthz' });
      expect(normal.statusCode).toBe(200);
      expect(capture.spans).toHaveLength(2);
      expect([...capture.endCalls.values()]).toEqual([1, 1]);
      expect(capture.spans[1]!.attributes['http.status_class']).toBe('2xx');
      expect(lines).toHaveLength(1);
      expect(observe).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
      await capture.provider.shutdown();
    }
  });

  it('finishes early router-error tracing exactly once without exposing the raw URL', async () => {
    const capture = collector(4);
    const lines: string[] = [];
    const observe = vi.fn(() => undefined);
    const cfg = config();
    const logger = createLogger(cfg, {
      destination: {
        write: (line: string) => {
          lines.push(line);
        },
      },
    });
    const app = buildApp({
      config: cfg,
      logger,
      tracing: capture.tracer,
      metrics: new LocalMetricReporter({ observe }),
    });
    try {
      const response = await app.inject({ url: '/%c0?private=secret' });
      expect(response.statusCode).toBe(400);
      expect(capture.spans).toHaveLength(1);
      expect([...capture.endCalls.values()]).toEqual([1]);
      expect(capture.spans[0]!.attributes).toEqual({
        'http.route': 'other',
        'http.method': 'GET',
        'http.status_class': '4xx',
      });
      expect(lines).toHaveLength(1);
      expect(observe).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(capture.spans[0]!.attributes) + lines.join('')).not.toMatch(
        /private|secret|%c0/,
      );
    } finally {
      await app.close();
      await capture.provider.shutdown();
    }
  });
  it('observes actual HTTP and readiness parent/child duration, deadline, failure and recovery', async () => {
    const capture = collector(16);
    let mode: 'ready' | 'failed' | 'timeout' = 'ready';
    let resolveQuery!: () => void;
    let releases = 0;
    const client = {
      query: async () => {
        if (mode === 'failed') throw new Error('private-sql-secret');
        if (mode === 'timeout')
          await new Promise<void>((resolve) => {
            resolveQuery = resolve;
          });
        return { rows: [{ value: 1 }] };
      },
      release: () => {
        releases++;
      },
    } as unknown as PoolClient;
    const pool = { connect: async () => client } as unknown as Pick<Pool, 'connect'>;
    const probe = new DatabaseReadiness(pool, 20);
    const app = buildApp({
      config: config(),
      tracing: capture.tracer,
      readiness: () => probe.check(),
    });
    try {
      expect(
        (
          await app.inject({
            url: '/healthz?private=secret',
            headers: {
              authorization: 'Bearer private-token',
              'x-forwarded-for': '192.0.2.1',
              traceparent: '00-ffffffffffffffffffffffffffffffff-eeeeeeeeeeeeeeee-01',
            },
          })
        ).statusCode,
      ).toBe(200);
      expect(capture.spans).toHaveLength(1);
      expect(capture.spans[0]!.name).toBe('http.request');
      for (const [state, status] of [
        ['ready', 200],
        ['failed', 503],
        ['timeout', 503],
        ['ready', 200],
      ] as const) {
        mode = state;
        const response = await app.inject({
          url: '/readyz?private=secret',
          headers: { authorization: 'Bearer private-token' },
        });
        expect(response.statusCode).toBe(status);
        if (state === 'timeout') {
          resolveQuery();
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
      expect(capture.spans).toHaveLength(9);
      expect(new Set(capture.spans.map((span) => span.spanContext().spanId)).size).toBe(9);
      expect([...capture.endCalls.values()]).toEqual(Array(9).fill(1));
      expect(capture.dropped()).toBe(0);
      const health = capture.spans[0]!;
      expect(health.resource.attributes).toEqual({});
      expect(health.spanContext().traceId).not.toBe('ffffffffffffffffffffffffffffffff');
      expect(health.attributes).toEqual({
        'http.route': '/healthz',
        'http.method': 'GET',
        'http.status_class': '2xx',
      });
      for (let index = 0; index < 4; index++) {
        const child = capture.spans[1 + index * 2]!;
        const parent = capture.spans[2 + index * 2]!;
        expect(child.name).toBe('readiness.check');
        expect(parent.name).toBe('http.request');
        expect(child.parentSpanContext?.spanId).toBe(parent.spanContext().spanId);
        expect(child.spanContext().traceId).toBe(parent.spanContext().traceId);
        expect(stamp(parent.startTime)).toBeLessThanOrEqual(stamp(child.startTime));
        expect(stamp(child.endTime)).toBeLessThanOrEqual(stamp(parent.endTime));
        expect(stamp(child.endTime) - stamp(child.startTime)).toBeGreaterThanOrEqual(0n);
        expect(child.status.code).toBe(
          index === 1 || index === 2 ? SpanStatusCode.ERROR : SpanStatusCode.OK,
        );
        expect(parent.status.code).toBe(
          index === 1 || index === 2 ? SpanStatusCode.ERROR : SpanStatusCode.OK,
        );
        expect(child.attributes).toEqual({});
      }
      expect(releases).toBe(4);
      const attributes = JSON.stringify(capture.spans.map((span) => span.attributes));
      expect(attributes).not.toMatch(/private|secret|192\.0\.2\.1|sql/i);
    } finally {
      await app.close();
      await capture.provider.shutdown();
    }
  });

  it('caps the in-process SDK sink and does not register a global provider', async () => {
    const capture = collector(3);
    const app = buildApp({ config: config(), tracing: capture.tracer });
    try {
      for (let i = 0; i < 6; i++)
        expect((await app.inject({ url: '/healthz' })).statusCode).toBe(200);
      expect(capture.spans).toHaveLength(3);
      expect(capture.dropped()).toBe(3);
      expect(trace.getTracer('unregistered-global').startSpan('global').isRecording()).toBe(false);
    } finally {
      await app.close();
      await capture.provider.shutdown();
    }
  });
  it('leaves tracing disabled by default', async () => {
    const capture = collector(4);
    const app = buildApp({ config: config() });
    try {
      expect((await app.inject({ url: '/healthz' })).statusCode).toBe(200);
      expect(capture.spans).toHaveLength(0);
    } finally {
      await app.close();
      await capture.provider.shutdown();
    }
  });
  it('uses explicit shared-runtime injection without touching the database on liveness', async () => {
    const capture = collector(4);
    const { app } = buildRuntimeApp(
      runtimeFixtureEnvironment(),
      undefined,
      undefined,
      undefined,
      capture.tracer,
    );
    try {
      expect((await app.inject({ url: '/healthz' })).statusCode).toBe(200);
      expect(capture.spans).toHaveLength(1);
      expect(capture.spans[0]!.attributes['http.route']).toBe('/healthz');
    } finally {
      await app.close();
      await capture.provider.shutdown();
    }
  });
  it('records sanitized HTTP error status classes from actual replies', async () => {
    const capture = collector(4);
    const app = buildApp({
      config: config(),
      tracing: capture.tracer,
      instrument: (instance) => {
        instance.get('/failure', async () => {
          throw new Error('private-exception');
        });
      },
    });
    try {
      expect((await app.inject({ url: '/unknown/private?token=secret' })).statusCode).toBe(404);
      expect((await app.inject({ url: '/failure' })).statusCode).toBe(500);
      expect(capture.spans.map((span) => span.attributes['http.status_class'])).toEqual([
        '4xx',
        '5xx',
      ]);
      expect(capture.spans.map((span) => span.status.code)).toEqual([
        SpanStatusCode.UNSET,
        SpanStatusCode.ERROR,
      ]);
      expect(capture.spans.map((span) => span.attributes['http.route'])).toEqual([
        'other',
        'other',
      ]);
      expect(JSON.stringify(capture.spans.map((span) => span.attributes))).not.toMatch(
        /unknown|private|secret|failure/,
      );
    } finally {
      await app.close();
      await capture.provider.shutdown();
    }
  });
  it('isolates a throwing actual SDK span processor from replies and logs', async () => {
    const output = vi.spyOn(process.stdout, 'write');
    const processor: SpanProcessor = {
      onStart() {},
      onEnd() {
        throw new Error('private-sdk-sink');
      },
      forceFlush: async () => {},
      shutdown: async () => {},
    };
    const provider = new TracerProvider({ resource: emptyResource(), spanProcessors: [processor] });
    const tracer = new LocalTracing(
      provider.getTracer('local-fixture'),
      ROOT_CONTEXT,
      trace.setSpan,
    );
    const app = buildApp({ config: config(), tracing: tracer, readiness: async () => true });
    try {
      expect((await app.inject({ url: '/readyz' })).statusCode).toBe(200);
      expect(tracer.failureCount()).toBe(2);
      expect(output.mock.calls.map(([chunk]) => String(chunk)).join('')).not.toContain(
        'private-sdk-sink',
      );
    } finally {
      await app.close();
      await provider.shutdown();
      output.mockRestore();
    }
  });

  it('isolates thrown tracer and span operations without leaking into replies or logs', async () => {
    const output = vi.spyOn(process.stdout, 'write');
    const throwing = {
      startSpan: () => {
        throw new Error('private-trace-failure');
      },
    } as unknown as Tracer;
    const tracer = new LocalTracing(throwing, ROOT_CONTEXT, trace.setSpan);
    const app = buildApp({ config: config(), tracing: tracer, readiness: async () => true });
    try {
      expect((await app.inject({ url: '/readyz' })).statusCode).toBe(200);
      expect(tracer.failureCount()).toBe(1);
      expect(output.mock.calls.map(([chunk]) => String(chunk)).join('')).not.toContain(
        'private-trace-failure',
      );
    } finally {
      await app.close();
      output.mockRestore();
    }
  });
  it('ends the request safely when child context, span attributes, status and sink end throw', async () => {
    const brokenSpan = {
      setAttribute: () => {
        throw new Error('private-attribute');
      },
      setStatus: () => {
        throw new Error('private-status');
      },
      end: () => {
        throw new Error('private-sink');
      },
    };
    const broken = { startSpan: () => brokenSpan } as unknown as Tracer;
    const tracer = new LocalTracing(broken, ROOT_CONTEXT, () => {
      throw new Error('private-context');
    });
    const output = vi.spyOn(process.stdout, 'write');
    const app = buildApp({ config: config(), tracing: tracer, readiness: async () => true });
    try {
      const response = await app.inject({ url: '/readyz' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ status: 'ok' });
      expect(tracer.failureCount()).toBe(4);
      expect(output.mock.calls.map(([chunk]) => String(chunk)).join('')).not.toMatch(
        /private-(attribute|status|sink|context)/,
      );
    } finally {
      await app.close();
      output.mockRestore();
    }
  });
});
