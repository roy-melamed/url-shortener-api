import type { Pool, PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { DatabaseReadiness } from '../../src/platform/readiness.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe('bounded direct database readiness', () => {
  it('returns success and failure without retaining a checked-out client', async () => {
    const release = vi.fn();
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ '?column?': 1 }] })
      .mockRejectedValueOnce(new Error('private db details'));
    const client = { query, release } as unknown as PoolClient;
    const connect = vi.fn().mockResolvedValue(client);
    const probe = new DatabaseReadiness({ connect } as unknown as Pick<Pool, 'connect'>, 100);
    expect(await probe.check()).toBe(true);
    expect(query).toHaveBeenCalledWith('SELECT 1');
    expect(release).toHaveBeenNthCalledWith(1, false);
    expect(await probe.check()).toBe(false);
    expect(release).toHaveBeenNthCalledWith(2, true);
  });

  it('limits pending acquisition to one, releases a late client, and recovers', async () => {
    vi.useFakeTimers();
    try {
      const pending = deferred<PoolClient>();
      const release = vi.fn();
      const query = vi.fn().mockResolvedValue({});
      const client = { query, release } as unknown as PoolClient;
      const connect = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(client);
      const probe = new DatabaseReadiness({ connect } as unknown as Pick<Pool, 'connect'>, 25);
      const first = probe.check();
      await vi.advanceTimersByTimeAsync(25);
      expect(await first).toBe(false);
      for (let i = 0; i < 20; i++) expect(await probe.check()).toBe(false);
      expect(connect).toHaveBeenCalledTimes(1);
      pending.resolve(client);
      await vi.advanceTimersByTimeAsync(0);
      expect(release).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledWith(true);
      expect(query).not.toHaveBeenCalled();
      expect(await probe.check()).toBe(true);
      expect(connect).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('destroys a timed-out query client once, keeps in-flight bounded and recovers after settlement', async () => {
    vi.useFakeTimers();
    try {
      const pending = deferred<unknown>();
      const release = vi.fn();
      const query = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue({});
      const client = { query, release } as unknown as PoolClient;
      const connect = vi.fn().mockResolvedValue(client);
      const probe = new DatabaseReadiness({ connect } as unknown as Pick<Pool, 'connect'>, 25);
      const first = probe.check();
      await vi.advanceTimersByTimeAsync(25);
      expect(await first).toBe(false);
      expect(release).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledWith(true);
      for (let i = 0; i < 20; i++) expect(await probe.check()).toBe(false);
      expect(connect).toHaveBeenCalledTimes(1);
      pending.reject(new Error('private query failure'));
      await vi.advanceTimersByTimeAsync(0);
      expect(release).toHaveBeenCalledOnce();
      expect(await probe.check()).toBe(true);
      expect(connect).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
