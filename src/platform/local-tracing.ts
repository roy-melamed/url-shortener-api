import type { Context, Span, Tracer } from '@opentelemetry/api';

/** A shared monotonic epoch avoids per-span wall-clock rounding skew. */
function timestamp(): [number, number] {
  const milliseconds = performance.timeOrigin + performance.now();
  const seconds = Math.floor(milliseconds / 1000);
  return [seconds, Math.floor((milliseconds - seconds * 1000) * 1_000_000)];
}

/** Explicit local tracing adapter; no global context, propagation or exporter. */
export class LocalTracing {
  private readonly parents = new WeakMap<object, Span>();
  private failures = 0;
  private readonly tracer: Tracer;
  private readonly root: Context;
  private readonly withSpan: (root: Context, span: Span) => Context;

  constructor(tracer: Tracer, root: Context, withSpan: (root: Context, span: Span) => Context) {
    this.tracer = tracer;
    this.root = root;
    this.withSpan = withSpan;
  }

  private failed(): void {
    this.failures = Math.min(Number.MAX_SAFE_INTEGER, this.failures + 1);
  }
  failureCount(): number {
    return this.failures;
  }
  start(request: object, route: unknown, method: unknown): void {
    if (this.parents.has(request)) return;
    try {
      const safeRoute = route === '/healthz' || route === '/readyz' ? route : 'other';
      const safeMethod = method === 'GET' || method === 'HEAD' ? method : 'other';
      const span = this.tracer.startSpan(
        'http.request',
        {
          kind: 1,
          root: true,
          startTime: timestamp(),
          attributes: { 'http.route': safeRoute, 'http.method': safeMethod },
        },
        this.root,
      );
      this.parents.set(request, span);
    } catch {
      this.failed();
    }
  }
  startReadiness(request: object): Span | undefined {
    const parent = this.parents.get(request);
    if (!parent) return undefined;
    try {
      return this.tracer.startSpan(
        'readiness.check',
        { startTime: timestamp() },
        this.withSpan(this.root, parent),
      );
    } catch {
      this.failed();
      return undefined;
    }
  }
  endReadiness(span: Span | undefined, ready: boolean): void {
    if (!span) return;
    this.finish(span, ready ? 1 : 2);
  }
  end(request: object, status: number): void {
    const span = this.parents.get(request);
    if (!span) return;
    this.parents.delete(request);
    try {
      span.setAttribute(
        'http.status_class',
        status >= 200 && status < 300
          ? '2xx'
          : status >= 300 && status < 400
            ? '3xx'
            : status >= 400 && status < 500
              ? '4xx'
              : status >= 500 && status < 600
                ? '5xx'
                : 'other',
      );
    } catch {
      this.failed();
    }
    this.finish(span, status === 0 || status >= 500 ? 2 : status >= 400 ? 0 : 1);
  }
  private finish(span: Span, code: 0 | 1 | 2): void {
    try {
      span.setStatus({ code });
    } catch {
      this.failed();
    }
    try {
      span.end(timestamp());
    } catch {
      this.failed();
    }
  }
}
