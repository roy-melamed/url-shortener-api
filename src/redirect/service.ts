import type { Pool } from 'pg';
import { isIP } from 'node:net';
import { AppError } from '../platform/errors.ts';
import { ulid } from '../platform/ulid.ts';
import { RedirectMetrics, type RedirectObservation } from './diagnostics.ts';

export interface ClickMessage {
  eventId: string;
  linkId: string;
  day: string;
  referrerHost: string;
  countryCode: string;
}
export interface ClickProducer {
  enqueue(message: ClickMessage): Promise<void>;
}
export interface RedirectRow {
  id: string;
  revision: string;
  expires_at: Date | null;
  disabled: boolean;
  destination: string | null;
}
export interface RedirectStore {
  lookup(
    slug: string,
    cached: { id: string; revision: string } | null,
  ): Promise<RedirectRow | null>;
}
type Positive = {
  kind: 'positive';
  id: string;
  revision: string;
  destination: string;
  until: number;
};
type Negative = { kind: 'negative'; until: number };
type Entry = Positive | Negative;

export class PostgresRedirectStore implements RedirectStore {
  private readonly pool: Pick<Pool, 'query'>;
  constructor(pool: Pick<Pool, 'query'>) {
    this.pool = pool;
  }
  async lookup(slug: string, cached: { id: string; revision: string } | null) {
    const query = {
      text: `SELECT id, redirect_revision::text AS revision, expires_at,
        disabled_at IS NOT NULL AS disabled,
        CASE WHEN id = $2::uuid AND redirect_revision = $3::bigint THEN NULL ELSE destination_url END AS destination
        FROM links WHERE slug = $1`,
      values: [slug, cached?.id ?? null, cached?.revision ?? null],
      query_timeout: 1000,
    };
    const result = await this.pool.query<RedirectRow>(query);
    return result.rows[0] ?? null;
  }
}

const unavailable = () => new AppError(503, 'INTERNAL', 'Redirect service unavailable.');
const missing = () => new AppError(404, 'NOT_FOUND', 'Link not found.');

export class RedirectService {
  readonly metrics = new RedirectMetrics();
  private readonly cache = new Map<string, Entry>();
  private readonly flights = new Set<string>();
  private readonly store: RedirectStore;
  private readonly monotonic: () => number;
  private readonly wall: () => number;
  private readonly producer?: ClickProducer;
  private readonly geo?: (ip: string) => string | null;
  private readonly onEmissionFailure: () => void;
  private pending = 0;
  constructor(options: {
    store: RedirectStore;
    monotonic?: () => number;
    wall?: () => number;
    producer?: ClickProducer;
    geo?: (ip: string) => string | null;
    onEmissionFailure?: () => void;
  }) {
    this.store = options.store;
    this.monotonic = options.monotonic ?? (() => performance.now());
    this.wall = options.wall ?? (() => Date.now());
    this.producer = options.producer;
    this.geo = options.geo;
    this.onEmissionFailure = options.onEmissionFailure ?? (() => {});
  }
  private put(slug: string, value: Entry) {
    this.cache.delete(slug);
    this.cache.set(slug, value);
    if (this.cache.size > 1000) this.cache.delete(this.cache.keys().next().value!);
  }
  private reportEmissionFailure() {
    try {
      this.onEmissionFailure();
    } catch {
      // Diagnostics must not change redirect behavior or reject detached work.
    }
  }
  private emit(linkId: string, ip: string, referrer: string | undefined, now: number) {
    let countryCode = 'ZZ',
      referrerHost = '(direct)';
    try {
      const country = this.geo?.(ip);
      if (country && /^[A-Z]{2}$/.test(country)) countryCode = country;
    } catch {
      /* GeoIP failure is not a redirect failure. */
    }
    try {
      if (referrer && referrer.length <= 2048) {
        const url = new URL(referrer);
        const host = url.hostname
          .toLowerCase()
          .replace(/^www\./, '')
          .replace(/\.$/, '');
        const literal = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
        const labels = host.split('.');
        if (
          ['http:', 'https:'].includes(url.protocol) &&
          !isIP(literal) &&
          host.length <= 253 &&
          labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
        )
          referrerHost = host;
      }
    } catch {
      /* Invalid referrer is direct. */
    }
    if (!this.producer || this.pending >= 128) {
      this.reportEmissionFailure();
      return;
    }
    const message: ClickMessage = {
      eventId: ulid(now),
      linkId,
      day: new Date(now).toISOString().slice(0, 10),
      referrerHost,
      countryCode,
    };
    this.pending++;
    void Promise.resolve()
      .then(() => this.producer!.enqueue(message))
      .catch(() => this.reportEmissionFailure())
      .finally(() => {
        this.pending--;
      });
  }
  async resolve(
    slug: string,
    ip: string,
    referrer?: string,
    observe?: (value: RedirectObservation) => void,
  ): Promise<string> {
    const report = (value: RedirectObservation) => {
      try {
        observe?.(value);
      } catch {
        /* Diagnostics must not change responses. */
      }
    };
    if (!/^[A-Za-z0-9]{3,50}$/.test(slug) || slug === 'healthz' || slug === 'readyz') {
      report({ result: 'unknown', cache: 'miss' });
      throw missing();
    }
    const started = this.monotonic();
    let cached = this.cache.get(slug);
    if (cached && cached.until <= started) {
      this.cache.delete(slug);
      cached = undefined;
    }
    if (cached) {
      this.cache.delete(slug);
      this.cache.set(slug, cached);
    }
    const cache = cached ? 'hit' : 'miss';
    if (cached?.kind === 'negative') {
      report({ result: 'unknown', cache });
      throw missing();
    }
    // At most one authority read per slug: request arrival order cannot prove
    // snapshot order. Competing requests fail closed instead of using stale data.
    // Keep the slot until the actual underlying work settles, even on timeout.
    if (this.flights.has(slug) || this.flights.size >= 64) {
      report({ result: 'unavailable', cache });
      throw unavailable();
    }
    this.flights.add(slug);
    let workDone = false,
      responseDone = false;
    const release = () => {
      if (workDone && responseDone) this.flights.delete(slug);
    };
    const work = Promise.resolve()
      .then(() => this.store.lookup(slug, cached?.kind === 'positive' ? cached : null))
      .finally(() => {
        workDone = true;
        release();
      });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let result: RedirectObservation['result'] = 'unavailable';
    try {
      const row = await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(unavailable()), 1000);
        }),
      ]);
      if (this.monotonic() - started >= 1000) throw unavailable();
      if (!row) {
        this.put(slug, { kind: 'negative', until: started + 30_000 });
        result = 'unknown';
        throw missing();
      }
      if (row.expires_at && row.expires_at.getTime() <= this.wall()) {
        this.cache.delete(slug);
        result = 'expired';
        throw new AppError(410, 'GONE', 'Link expired.');
      }
      if (row.disabled) {
        this.cache.delete(slug);
        result = 'unknown';
        throw missing();
      }
      const destination =
        row.destination ??
        (cached?.kind === 'positive' && cached.id === row.id && cached.revision === row.revision
          ? cached.destination
          : null);
      if (!destination) throw unavailable();
      let safe: string;
      try {
        const parsed = new URL(destination);
        if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error();
        safe = parsed.href;
      } catch {
        throw unavailable();
      }
      if (row.expires_at && row.expires_at.getTime() <= this.wall()) {
        this.cache.delete(slug);
        result = 'expired';
        throw new AppError(410, 'GONE', 'Link expired.');
      }
      this.put(slug, {
        kind: 'positive',
        id: row.id,
        revision: row.revision,
        destination,
        until:
          row.destination === null && cached?.kind === 'positive' ? cached.until : started + 60_000,
      });
      this.emit(row.id, ip, referrer, this.wall());
      result = 'active';
      return safe;
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw unavailable();
    } finally {
      if (timer) clearTimeout(timer);
      responseDone = true;
      release();
      report({ result, cache });
    }
  }
}
