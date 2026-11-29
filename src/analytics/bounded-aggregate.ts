import { Pool, type PoolClient } from 'pg';
import type { ClickMessage } from '../redirect/service.ts';
import { ClickAggregator } from './aggregate.ts';

export interface BatchLimits {
  totalMs: number;
  checkoutMs: number;
  statementMs: number;
  lockMs: number;
  idleTransactionMs: number;
}

export const LOCAL_BATCH_LIMITS: Readonly<BatchLimits> = Object.freeze({
  totalMs: 12_000,
  checkoutMs: 1_000,
  statementMs: 1_000,
  lockMs: 250,
  idleTransactionMs: 2_000,
});

/** Failure means no confirmed timely commit; the transport must not ACK. */
export class BatchDeadlineError extends Error {
  constructor() {
    super('Analytics batch deadline exceeded.');
    this.name = 'BatchDeadlineError';
  }
}

/** Dedicated pool for the explicit disposable local worker; never discovers a target. */
export function createLocalWorkerPool(connectionString: string, schema: string): Pool {
  const url = new URL(connectionString);
  if (
    url.protocol !== 'postgres:' ||
    url.hostname !== '127.0.0.1' ||
    url.pathname !== '/account_auth_test' ||
    url.username !== 'postgres' ||
    url.password ||
    url.search ||
    url.hash ||
    !/^[1-9]\d{0,4}$/.test(url.port) ||
    Number(url.port) > 65535 ||
    !/^account_fixture_[0-9a-f]{32}$/.test(schema)
  )
    throw new Error('Invalid local worker database fixture.');
  return new Pool({
    connectionString,
    options: `-c search_path=${schema},public`,
    max: 1,
    connectionTimeoutMillis: 1000,
  });
}

/**
 * Runs the existing aggregator on a single dedicated, non-pipelined pool
 * checkout. The absolute lifetime starts before checkout and includes COMMIT.
 * A late or lost COMMIT result is deliberately treated as ambiguous.
 *
 * This is not a scheduler and owns no pool or transport. Callers must use a
 * separate worker pool with bounded connection configuration.
 */
export class BoundedClickAggregator {
  private readonly pool: Pick<Pool, 'connect'>;
  private readonly limits: Readonly<BatchLimits>;
  private admitted = false;

  get maxBatchMs(): number {
    return this.limits.totalMs;
  }

  constructor(pool: Pick<Pool, 'connect'>, limits: Readonly<BatchLimits> = LOCAL_BATCH_LIMITS) {
    if (
      [
        limits.totalMs,
        limits.checkoutMs,
        limits.statementMs,
        limits.lockMs,
        limits.idleTransactionMs,
      ].some((n) => !Number.isSafeInteger(n) || n < 1 || n > 60_000) ||
      limits.checkoutMs > limits.totalMs
    )
      throw new Error('Invalid analytics batch limits.');
    this.pool = pool;
    this.limits = { ...limits };
  }

  async aggregate(messages: readonly ClickMessage[]) {
    if (this.admitted) throw new Error('Analytics worker busy.');
    this.admitted = true;
    let checkoutPending = false;
    let finished = false;
    const releaseAdmission = () => {
      if (finished && !checkoutPending) this.admitted = false;
    };
    const started = performance.now();
    const end = started + this.limits.totalMs;
    let client: PoolClient | undefined;
    let released = false;
    let stopped = false;
    let rejectStop!: (error: Error) => void;
    const stopSignal = new Promise<never>((_, reject) => {
      rejectStop = reject;
    });
    // The signal can fire between queries, when there is no active race.
    void stopSignal.catch(() => {});
    const discard = () => {
      if (client && !released) {
        released = true;
        client.release(new BatchDeadlineError());
      }
    };
    const stop = () => {
      if (stopped) return;
      stopped = true;
      discard();
      rejectStop(new BatchDeadlineError());
    };
    const check = () => {
      if (!stopped && performance.now() >= end) stop();
      if (stopped) throw new BatchDeadlineError();
    };
    const totalTimer = setTimeout(stop, this.limits.totalMs);
    let checkoutTimer: ReturnType<typeof setTimeout> | undefined;

    const boundedPool = {
      connect: async () => {
        check();
        const checkoutEnd = Math.min(end, started + this.limits.checkoutMs);
        checkoutTimer = setTimeout(stop, Math.max(0, checkoutEnd - performance.now()));
        checkoutPending = true;
        const checkout = Promise.resolve()
          .then(() => {
            check();
            return this.pool.connect();
          })
          .then((acquired) => {
            if (stopped || performance.now() >= checkoutEnd) {
              stop();
              acquired.release(new BatchDeadlineError());
              throw new BatchDeadlineError();
            }
            client = acquired;
            return acquired;
          })
          .finally(() => {
            checkoutPending = false;
            releaseAdmission();
          });
        const acquired = await Promise.race([checkout, stopSignal]);
        if (checkoutTimer) clearTimeout(checkoutTimer);
        checkoutTimer = undefined;
        check();
        const query = async (...args: unknown[]) => {
          check();
          // Install server-side safeguards in the transaction, before any
          // aggregator writes. Numeric values are validated in the constructor.
          if (args[0] === 'BEGIN') {
            args[0] = `BEGIN; SET LOCAL statement_timeout = ${this.limits.statementMs}; SET LOCAL lock_timeout = ${this.limits.lockMs}; SET LOCAL idle_in_transaction_session_timeout = ${this.limits.idleTransactionMs}`;
          }
          const work = (acquired.query as unknown as (...a: unknown[]) => Promise<unknown>)(
            ...args,
          );
          const result = await Promise.race([work, stopSignal]);
          check();
          return result;
        };
        return {
          query,
          release: (error?: Error) => {
            if (!released) {
              released = true;
              acquired.release(error);
            }
          },
        };
      },
    } as unknown as Pick<Pool, 'connect'>;
    try {
      const result = await new ClickAggregator(boundedPool).aggregate(messages);
      check();
      return result;
    } finally {
      clearTimeout(totalTimer);
      if (checkoutTimer) clearTimeout(checkoutTimer);
      // Covers a synchronous error between successful checkout and the
      // aggregator taking ownership of the wrapped client.
      if (client && !released) discard();
      finished = true;
      releaseAdmission();
    }
  }
}
