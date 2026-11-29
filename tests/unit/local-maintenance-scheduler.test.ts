import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalMaintenanceScheduler } from '../../src/analytics/local-maintenance-scheduler.ts';
import { createFixtureMaintenance } from '../../src/analytics/local-maintenance-fixture.ts';

afterEach(() => vi.useRealTimers());

describe('opt-in local maintenance scheduling', () => {
  it('is inert by default and rejects an invalid fixture before any connection', () => {
    const target = {
      containerId: 'bad',
      owner: 'bad',
      schema: 'public',
      databaseUrl: 'postgres://inert.invalid/db',
    };
    expect(createFixtureMaintenance({ target, report: () => {}, onError: () => {} })).toBeNull();
    expect(() =>
      createFixtureMaintenance({ enabled: true, target, report: () => {}, onError: () => {} }),
    ).toThrow('Invalid maintenance fixture.');
  });
  it('rejects inert non-fixture target variants before daemon lookup or connection', () => {
    const base = {
      containerId: 'a'.repeat(64),
      owner: 'b'.repeat(32),
      schema: `account_fixture_${'c'.repeat(32)}`,
      databaseUrl: 'postgres://postgres@127.0.0.1:5432/account_auth_test',
    };
    for (const target of [
      { ...base, databaseUrl: 'postgres://postgres@inert.invalid:5432/account_auth_test' },
      { ...base, databaseUrl: 'postgres://postgres:secret@127.0.0.1:5432/account_auth_test' },
      {
        ...base,
        databaseUrl: 'postgres://postgres@127.0.0.1:5432/account_auth_test?host=inert.invalid',
      },
      { ...base, schema: 'public' },
    ])
      expect(() =>
        createFixtureMaintenance({ enabled: true, target, report: () => {}, onError: () => {} }),
      ).toThrow('Invalid maintenance fixture.');
  });
  it('automatically dispatches separate UTC jobs at 03:00 and 04:00 only once per day', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-08T02:59:00Z'));
    const runJob = vi.fn().mockResolvedValue(1);
    const report = vi.fn();
    const onError = vi.fn();
    const scheduler = new LocalMaintenanceScheduler({ maintenance: { runJob }, report, onError });
    expect(scheduler.start()).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runJob).not.toHaveBeenCalled();
    vi.setSystemTime(new Date('2026-03-08T02:59:00Z'));
    expect(scheduler.start(true)).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runJob.mock.calls.map((c) => c[0])).toEqual([
      'aggregate-purge',
      'dedup-gc',
      'idempotency-gc',
    ]);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(runJob.mock.calls.map((c) => c[0])).toEqual([
      'aggregate-purge',
      'dedup-gc',
      'idempotency-gc',
      'tombstone-audit',
    ]);
    expect(report).toHaveBeenCalledTimes(4);
    expect(onError).not.toHaveBeenCalled();
    await scheduler.tick();
    expect(runJob).toHaveBeenCalledTimes(4);
    scheduler.stop();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(runJob).toHaveBeenCalledTimes(4);
  });
  it('fails visibly, does not overlap, and retries only the failed job', async () => {
    let resolve!: (value: number) => void;
    const runJob = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<number>((r) => {
            resolve = r;
          }),
      )
      .mockRejectedValueOnce(new Error('fixture failure'))
      .mockResolvedValue(0);
    const scheduler = new LocalMaintenanceScheduler({
      maintenance: { runJob },
      clock: () => new Date('2026-03-08T04:00:00Z'),
      report: () => {},
      onError: () => {},
    });
    const first = scheduler.tick();
    await expect(scheduler.tick()).rejects.toThrow('Maintenance already running.');
    resolve(0);
    await expect(first).rejects.toThrow('Scheduled maintenance failed.');
    await scheduler.tick();
    expect(runJob.mock.calls.map((c) => c[0])).toEqual([
      'aggregate-purge',
      'dedup-gc',
      'idempotency-gc',
      'tombstone-audit',
      'dedup-gc',
    ]);
  });
  it('surfaces automatic dispatch failures to the explicit error callback', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-08T02:59:00Z'));
    const onError = vi.fn();
    const scheduler = new LocalMaintenanceScheduler({
      maintenance: { runJob: vi.fn().mockRejectedValue(new Error('fixture failure')) },
      report: () => {},
      onError,
    });
    scheduler.start(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]![0]).toBeInstanceOf(AggregateError);
    scheduler.stop();
  });
  it('fences stale timer callbacks and draining jobs across stop and restart', async () => {
    let held!: (value: number) => void;
    const runJob = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<number>((resolve) => {
            held = resolve;
          }),
      )
      .mockResolvedValue(0);
    let next = 0;
    const callbacks = new Map<number, () => void>();
    const all: Array<() => void> = [];
    const report = vi.fn();
    const scheduler = new LocalMaintenanceScheduler({
      maintenance: { runJob },
      clock: () => new Date('2026-03-08T03:00:00Z'),
      report,
      onError: () => {},
      timers: {
        set: (fn) => {
          const id = ++next;
          callbacks.set(id, fn);
          all.push(fn);
          return id;
        },
        clear: (id) => {
          callbacks.delete(id as number);
        },
      },
    });
    scheduler.start(true);
    const first = callbacks.get(1)!;
    callbacks.delete(1);
    first();
    expect(runJob).toHaveBeenCalledTimes(1);
    scheduler.stop();
    scheduler.start(true);
    expect(callbacks.size).toBe(1);
    held(0);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(runJob).toHaveBeenCalledTimes(1);
    expect(report).not.toHaveBeenCalled();
    expect(callbacks.size).toBe(1);
    scheduler.stop();
    expect(callbacks.size).toBe(0);
    for (const stale of all) stale();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(runJob).toHaveBeenCalledTimes(1);
  });
});
