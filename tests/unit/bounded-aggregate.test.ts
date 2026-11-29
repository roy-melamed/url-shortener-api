import type { Pool, PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { BoundedClickAggregator } from '../../src/analytics/bounded-aggregate.ts';

const limits = {
  totalMs: 100,
  checkoutMs: 50,
  statementMs: 100,
  lockMs: 50,
  idleTransactionMs: 100,
};

describe('bounded analytics transaction', () => {
  it('rejects invalid limits before a checkout', () => {
    const connect = vi.fn();
    expect(
      () => new BoundedClickAggregator({ connect } as unknown as Pool, { ...limits, totalMs: 0 }),
    ).toThrow('Invalid analytics batch limits.');
    expect(connect).not.toHaveBeenCalled();
  });

  it('discards a checkout arriving after the deadline without beginning work', async () => {
    let deliver!: (client: PoolClient) => void;
    const release = vi.fn();
    const query = vi.fn();
    const pool = {
      connect: () =>
        new Promise<PoolClient>((resolve) => {
          deliver = resolve;
        }),
    } as unknown as Pool;
    const aggregate = new BoundedClickAggregator(pool, limits).aggregate([]);
    const rejected = expect(aggregate).rejects.toMatchObject({ name: 'BatchDeadlineError' });
    await rejected;
    deliver({ release, query } as unknown as PoolClient);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(query).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
    expect(release.mock.calls[0]![0]).toMatchObject({ name: 'BatchDeadlineError' });
  });

  it('discards a stalled commit and cannot report success even if its reply arrives later', async () => {
    let finishCommit!: (value: unknown) => void;
    const release = vi.fn();
    const statements: string[] = [];
    const query = vi.fn((sql: string) => {
      statements.push(sql);
      if (sql === 'COMMIT')
        return new Promise((resolve) => {
          finishCommit = resolve;
        });
      return Promise.resolve({ rows: [] });
    });
    const pool = {
      connect: async () => ({ query, release }),
    } as unknown as Pool;
    let acknowledgements = 0;
    const result = new BoundedClickAggregator(pool, limits).aggregate([]).then(() => {
      acknowledgements++;
    });
    await expect(result).rejects.toMatchObject({ name: 'BatchDeadlineError' });
    expect(release).toHaveBeenCalledTimes(1);
    expect(release.mock.calls[0]![0]).toMatchObject({ name: 'BatchDeadlineError' });
    expect(statements.some((sql) => sql === 'ROLLBACK')).toBe(false);
    finishCommit({ rows: [] });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(acknowledgements).toBe(0);
    expect(release).toHaveBeenCalledTimes(1);
    expect(statements[0]).toContain('SET LOCAL statement_timeout');
  });
});
