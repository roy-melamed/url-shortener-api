export type RedirectResult = 'active' | 'expired' | 'unknown' | 'unavailable';
export type RedirectCache = 'hit' | 'miss';
export type RedirectObservation = Readonly<{ result: RedirectResult; cache: RedirectCache }>;

const observations = new WeakMap<object, RedirectObservation>();

/** Only route-owned trusted observations are attached; never serialize request data. */
export function recordRedirect(request: object, observation: RedirectObservation): void {
  observations.set(request, observation);
}
export function redirectObservation(request: object): RedirectObservation | undefined {
  return observations.get(request);
}

/** Local bounded counter; no exporter, network, labels from requests or backend. */
export class RedirectMetrics {
  readonly name = 'redirect.requests';
  private readonly values = new Map<string, number>();
  record(observation: RedirectObservation): void {
    const key = `${observation.result}:${observation.cache}`;
    this.values.set(key, Math.min(Number.MAX_SAFE_INTEGER, (this.values.get(key) ?? 0) + 1));
  }
  snapshot(): ReadonlyArray<{ result: RedirectResult; cache: RedirectCache; count: number }> {
    const output: Array<{ result: RedirectResult; cache: RedirectCache; count: number }> = [];
    for (const result of ['active', 'expired', 'unknown', 'unavailable'] as const)
      for (const cache of ['hit', 'miss'] as const) {
        const count = this.values.get(`${result}:${cache}`) ?? 0;
        if (count) output.push({ result, cache, count });
      }
    return output;
  }
}
