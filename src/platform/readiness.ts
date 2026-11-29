import type { Pool, PoolClient } from 'pg';

/**
 * One bounded probe at a time, using the existing pool only. A timed-out
 * acquisition cannot be cancelled by pg: keep the slot occupied until it
 * settles, then immediately release any late client without querying it.
 * A timed-out query destroys its checked-out client. Never retain diagnostics.
 */
export class DatabaseReadiness {
  private busy = false;
  private readonly pool: Pick<Pool, 'connect'>;
  private readonly timeoutMs: number;

  constructor(pool: Pick<Pool, 'connect'>, timeoutMs = 1_000) {
    this.pool = pool;
    this.timeoutMs = timeoutMs;
  }

  async check(): Promise<boolean> {
    if (this.busy) return false;
    this.busy = true;
    let expired = false;
    let client: PoolClient | undefined;
    let released = false;
    const release = (destroy: boolean) => {
      if (!client || released) return;
      released = true;
      try {
        client.release(destroy);
      } catch {
        // The HTTP response never exposes pool or driver diagnostics.
      }
    };
    const operation = (async () => {
      try {
        client = await this.pool.connect();
        if (expired) return false;
        await client.query('SELECT 1');
        if (expired) return false;
        release(false);
        return true;
      } catch {
        release(true);
        return false;
      } finally {
        release(expired);
        this.busy = false;
      }
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<false>((resolve) => {
          timer = setTimeout(() => {
            expired = true;
            release(true);
            resolve(false);
          }, this.timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
