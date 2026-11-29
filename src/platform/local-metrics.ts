import type { RedirectObservation } from '../redirect/diagnostics.ts';

const routes = new Set([
  '/healthz',
  '/readyz',
  '/:slug',
  '/v1/users',
  '/v1/auth/sessions',
  '/v1/auth/tokens/refresh',
  '/v1/auth/emails/verify',
  '/v1/me',
  '/v1/auth/api-keys',
  '/v1/auth/api-keys/:id',
  '/v1/links',
  '/v1/links/:id',
  '/v1/links/:id/disabled',
  '/v1/links/:id/analytics',
  '/v1/links/:id/qr',
]);
const results = new Set(['active', 'expired', 'unknown', 'unavailable']);
const caches = new Set(['hit', 'miss']);
const statuses = new Set(['2xx', '3xx', '4xx', '5xx', 'other']);
const bounds = [1, 5, 25, 100, 500, 1000] as const;
const increment = (n: number) => Math.min(Number.MAX_SAFE_INTEGER, n + 1);

export interface LocalMetricObservation {
  route: string;
  status: '2xx' | '3xx' | '4xx' | '5xx' | 'other';
  durationMs: number;
  redirect?: RedirectObservation;
}

/** Only bounded projections are sent to a synchronous in-process sink. */
export interface LocalMetricSink {
  observe(value: LocalMetricObservation): undefined;
}

export class LocalMetricReporter {
  private failures = 0;
  private quarantined = false;
  constructor(privateSink: LocalMetricSink) {
    this.sink = privateSink;
  }
  private readonly sink: LocalMetricSink;

  record(
    route: unknown,
    status: unknown,
    duration: unknown,
    redirect: RedirectObservation | undefined,
  ): void {
    const routeLabel = typeof route === 'string' && routes.has(route) ? route : 'other';
    const code = typeof status === 'number' && Number.isInteger(status) ? status : 0;
    const statusLabel =
      code >= 200 && code < 300
        ? '2xx'
        : code >= 300 && code < 400
          ? '3xx'
          : code >= 400 && code < 500
            ? '4xx'
            : code >= 500 && code < 600
              ? '5xx'
              : 'other';
    const durationMs =
      typeof duration === 'number' && Number.isFinite(duration)
        ? Math.max(0, Math.min(60_000, duration))
        : 0;
    const safeRedirect =
      redirect && results.has(redirect.result) && caches.has(redirect.cache)
        ? { result: redirect.result, cache: redirect.cache }
        : undefined;
    if (this.quarantined) {
      this.failures = increment(this.failures);
      return;
    }
    try {
      const returned: unknown = this.sink.observe({
        route: routeLabel,
        status: statusLabel,
        durationMs,
        ...(safeRedirect ? { redirect: safeRedirect } : {}),
      });
      if (returned !== undefined) {
        // A nonconforming asynchronous sink is quarantined permanently. At
        // most one thenable is observed, avoiding a growing queue of handlers.
        this.quarantined = true;
        this.failures = increment(this.failures);
        if ((typeof returned === 'object' && returned !== null) || typeof returned === 'function')
          void Promise.resolve(returned).catch(() => {});
      }
    } catch {
      this.failures = increment(this.failures);
    }
  }
  failureCount(): number {
    return this.failures;
  }
}

/** Bounded, synchronous interval accumulator; no exporter, clock, buffer, or network. */
export class InMemoryLocalMetrics implements LocalMetricSink {
  private total = 0;
  private errors = 0;
  private readonly histogram = Array<number>(bounds.length + 1).fill(0);
  private readonly routeCounts = new Map<string, number>();
  private readonly redirectCounts = new Map<string, number>();
  private readonly breakdown = new Map<
    string,
    {
      route: string;
      status: LocalMetricObservation['status'];
      requests: number;
      histogram: number[];
    }
  >();

  observe(value: LocalMetricObservation): undefined {
    const route = routes.has(value.route) ? value.route : 'other';
    const status = statuses.has(value.status) ? value.status : 'other';
    const duration = Number.isFinite(value.durationMs)
      ? Math.max(0, Math.min(60_000, value.durationMs))
      : 0;
    this.total = increment(this.total);
    if (status === '4xx' || status === '5xx') this.errors = increment(this.errors);
    const bucket = bounds.findIndex((bound) => duration <= bound);
    const index = bucket < 0 ? bounds.length : bucket;
    this.histogram[index] = increment(this.histogram[index]!);
    this.routeCounts.set(route, increment(this.routeCounts.get(route) ?? 0));
    const key = `${route}|${status}`;
    let cell = this.breakdown.get(key);
    if (!cell) {
      cell = { route, status, requests: 0, histogram: Array<number>(bounds.length + 1).fill(0) };
      this.breakdown.set(key, cell);
    }
    cell.requests = increment(cell.requests);
    cell.histogram[index] = increment(cell.histogram[index]!);
    if (value.redirect && results.has(value.redirect.result) && caches.has(value.redirect.cache)) {
      const key = `${value.redirect.result}:${value.redirect.cache}`;
      this.redirectCounts.set(key, increment(this.redirectCounts.get(key) ?? 0));
    }
    return undefined;
  }

  /** Caller supplies the measured interval; counters are reset only after validation. */
  drain(intervalSeconds: number) {
    if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0)
      throw new Error('Invalid metrics interval.');
    const result = {
      intervalSeconds,
      requests: this.total,
      requestsPerSecond: Math.min(Number.MAX_VALUE, this.total / intervalSeconds),
      errors: this.errors,
      errorsPerSecond: Math.min(Number.MAX_VALUE, this.errors / intervalSeconds),
      histogram: this.histogram.map((count, index) => ({
        upperInclusiveMs: bounds[index] ?? 'inf',
        count,
      })),
      routes: Object.fromEntries(this.routeCounts),
      redirects: Object.fromEntries(this.redirectCounts),
      breakdown: [...this.breakdown.values()]
        .sort((a, b) => a.route.localeCompare(b.route) || a.status.localeCompare(b.status))
        .map((cell) => ({
          route: cell.route,
          status: cell.status,
          requests: cell.requests,
          requestsPerSecond: Math.min(Number.MAX_VALUE, cell.requests / intervalSeconds),
          histogram: cell.histogram.map((count, index) => ({
            upperInclusiveMs: bounds[index] ?? 'inf',
            count,
          })),
        })),
    };
    this.total = 0;
    this.errors = 0;
    this.histogram.fill(0);
    this.routeCounts.clear();
    this.redirectCounts.clear();
    this.breakdown.clear();
    return result;
  }
}
