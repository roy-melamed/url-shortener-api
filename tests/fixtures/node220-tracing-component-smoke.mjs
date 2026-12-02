import assert from 'node:assert/strict';
import process from 'node:process';
import console from 'node:console';
import Fastify from 'fastify';
import { ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import { emptyResource } from '@opentelemetry/resources';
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
const tracing = new LocalTracing(
  provider.getTracer('node220-component'),
  ROOT_CONTEXT,
  trace.setSpan,
);
const app = Fastify({ logger: false });
app.addHook('onRequest', async (request) =>
  tracing.start(request, request.routeOptions.url, request.method),
);
app.addHook('onResponse', async (request, reply) => tracing.end(request, reply.statusCode));
app.get('/healthz', async () => ({ status: 'ok' }));
app.get('/readyz', async (request) => {
  const span = tracing.startReadiness(request);
  try {
    return { status: 'ok' };
  } finally {
    tracing.endReadiness(span, true);
  }
});
try {
  assert.equal((await app.inject({ url: '/healthz' })).statusCode, 200);
  assert.equal((await app.inject({ url: '/readyz' })).statusCode, 200);
  assert.equal(spans.length, 3);
  assert.equal(spans[1].name, 'readiness.check');
  assert.equal(spans[1].parentSpanContext.spanId, spans[2].spanContext().spanId);
  console.log('node22.0 compiled tracing component + Fastify smoke: PASS');
} finally {
  await app.close();
  await provider.shutdown();
}
