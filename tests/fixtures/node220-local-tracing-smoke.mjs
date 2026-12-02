import assert from 'node:assert/strict';
import process from 'node:process';
import console from 'node:console';
import { ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import { emptyResource } from '@opentelemetry/resources';
import { buildApp } from '../../dist/app.js';
import { loadConfig } from '../../dist/platform/config.js';
import { LocalTracing } from '../../dist/platform/local-tracing.js';

assert.equal(process.versions.node, '22.0.0');
const spans = [];
const processor = {
  onStart() {},
  onEnd(span) {
    if (spans.length < 8) spans.push(span);
  },
  async forceFlush() {},
  async shutdown() {},
};
const provider = new TracerProvider({ resource: emptyResource(), spanProcessors: [processor] });
const tracing = new LocalTracing(provider.getTracer('node220-smoke'), ROOT_CONTEXT, trace.setSpan);
const app = buildApp({
  config: loadConfig({ DATABASE_URL: 'fixture-only', LOG_LEVEL: 'silent' }),
  tracing,
  readiness: async () => true,
});
try {
  assert.equal((await app.inject({ url: '/healthz' })).statusCode, 200);
  assert.equal((await app.inject({ url: '/readyz' })).statusCode, 200);
  assert.equal(spans.length, 3);
  assert.equal(spans[1].name, 'readiness.check');
  assert.equal(spans[1].parentSpanContext.spanId, spans[2].spanContext().spanId);
  console.log('node22.0 compiled local tracing smoke: PASS');
} finally {
  await app.close();
  await provider.shutdown();
}
