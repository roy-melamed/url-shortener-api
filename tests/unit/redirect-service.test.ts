import { describe, expect, it, vi } from 'vitest';
import { RedirectService, type RedirectRow } from '../../src/redirect/service.ts';

const row = (revision = '1'): RedirectRow => ({
  id: '11111111-1111-4111-8111-111111111111',
  revision,
  expires_at: null,
  disabled: false,
  destination: 'https://example.invalid/',
});
describe('redirect admission and failure boundaries', () => {
  it('does not extend positive payload lifetime on repeated hits', async () => {
    let time = 0;
    const lookup = vi
      .fn()
      .mockImplementation(async (_slug, cached) =>
        cached ? { ...row(), destination: null } : row(),
      );
    const service = new RedirectService({ store: { lookup }, monotonic: () => time });
    await service.resolve('Example', '192.0.2.1');
    time = 59_999;
    await service.resolve('Example', '192.0.2.1');
    expect(lookup.mock.calls[1]![1]).toMatchObject({ revision: '1' });
    time = 60_000;
    await service.resolve('Example', '192.0.2.1');
    expect(lookup.mock.calls[2]![1]).toBeNull();
  });
  it('serializes same-key snapshots so competing reads cannot reorder authority', async () => {
    let release!: (value: RedirectRow) => void;
    const lookup = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<RedirectRow>((resolve) => {
            release = resolve;
          }),
      )
      .mockResolvedValueOnce(row('2'));
    const service = new RedirectService({ store: { lookup } });
    const delayed = service.resolve('Example', '192.0.2.1');
    await Promise.resolve();
    await expect(service.resolve('Example', '192.0.2.1')).rejects.toMatchObject({
      statusCode: 503,
    });
    expect(lookup).toHaveBeenCalledTimes(1);
    release(row('1'));
    expect(await delayed).toBe('https://example.invalid/');
    expect(await service.resolve('Example', '192.0.2.1')).toBe('https://example.invalid/');
    expect(lookup).toHaveBeenCalledTimes(2);
  });
  it('keeps timed-out work accounted until it settles and caps total outstanding queries', async () => {
    vi.useFakeTimers();
    try {
      const releases: Array<(value: RedirectRow) => void> = [];
      const lookup = vi.fn().mockImplementation(
        () =>
          new Promise<RedirectRow>((resolve) => {
            releases.push(resolve);
          }),
      );
      const enqueue = vi.fn().mockResolvedValue(undefined);
      const service = new RedirectService({ store: { lookup }, producer: { enqueue } });
      const pending = Array.from({ length: 64 }, (_, i) =>
        service.resolve(`Slug${i}`, '192.0.2.1').catch((error: unknown) => error),
      );
      await Promise.resolve();
      await expect(service.resolve('Another', '192.0.2.1')).rejects.toMatchObject({
        statusCode: 503,
      });
      await vi.advanceTimersByTimeAsync(1000);
      const results = await Promise.all(pending);
      expect(results).toEqual(
        Array.from({ length: 64 }, () => expect.objectContaining({ statusCode: 503 })),
      );
      await expect(service.resolve('Another', '192.0.2.1')).rejects.toMatchObject({
        statusCode: 503,
      });
      await expect(service.resolve('Slug0', '192.0.2.1')).rejects.toMatchObject({
        statusCode: 503,
      });
      expect(lookup).toHaveBeenCalledTimes(64);
      releases.forEach((release) => release(row()));
      await vi.runAllTicks();
      await Promise.resolve();
      await Promise.resolve();
      expect(enqueue).not.toHaveBeenCalled();
      lookup.mockResolvedValueOnce({ ...row(), disabled: true });
      await expect(service.resolve('Slug0', '192.0.2.1')).rejects.toMatchObject({
        statusCode: 404,
      });
    } finally {
      vi.useRealTimers();
    }
  });
  it('rejects results past the monotonic deadline even if timer delivery is delayed', async () => {
    let time = 0;
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const service = new RedirectService({
      monotonic: () => time,
      store: {
        lookup: async () => {
          time = 1000;
          return row();
        },
      },
      producer: { enqueue },
    });
    await expect(service.resolve('Example', '192.0.2.1')).rejects.toMatchObject({
      statusCode: 503,
    });
    expect(enqueue).not.toHaveBeenCalled();
  });
  it('suppresses literal IPv4/IPv6 referrers while retaining valid DNS host only', async () => {
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const service = new RedirectService({
      store: { lookup: async () => row() },
      producer: { enqueue },
    });
    for (const referrer of [
      'http://192.0.2.5/path',
      'http://[2001:db8::1]/path',
      'https://www.example.invalid/path?secret=x',
    ])
      await service.resolve('Example', '192.0.2.1', referrer);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(enqueue.mock.calls.map((call) => call[0].referrerHost)).toEqual([
      '(direct)',
      '(direct)',
      'example.invalid',
    ]);
  });
  it('keeps redirect success when diagnostics throw, including rejected producer and saturation', async () => {
    const service = new RedirectService({
      store: { lookup: async () => row() },
      producer: {
        enqueue: async () => {
          throw new Error('sensitive');
        },
      },
      onEmissionFailure: () => {
        throw new Error('diagnostic');
      },
    });
    expect(await service.resolve('Example', '192.0.2.1')).toBe('https://example.invalid/');
    await new Promise<void>((resolve) => setImmediate(resolve));
    const saturated = new RedirectService({
      store: { lookup: async () => row() },
      producer: { enqueue: () => new Promise<void>(() => {}) },
      onEmissionFailure: () => {
        throw new Error('diagnostic');
      },
    });
    for (let i = 0; i < 129; i++)
      expect(await saturated.resolve('Example', '192.0.2.1')).toBe('https://example.invalid/');
  });
  it('fails closed on storage errors and preserves JSON 404/410 semantics', async () => {
    const lookup = vi
      .fn()
      .mockRejectedValueOnce(new Error('sensitive'))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...row(), expires_at: new Date(0), disabled: true });
    const service = new RedirectService({ store: { lookup }, wall: () => 1 });
    await expect(service.resolve('Error', '192.0.2.1')).rejects.toMatchObject({
      statusCode: 503,
      message: 'Redirect service unavailable.',
    });
    await expect(service.resolve('Absent', '192.0.2.1')).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.resolve('Expired', '192.0.2.1')).rejects.toMatchObject({
      statusCode: 410,
    });
  });
  it('does not wait for unavailable producer and sanitizes producer failure', async () => {
    const failed = vi.fn();
    const enqueue = vi.fn().mockRejectedValue(new Error('private target'));
    const service = new RedirectService({
      store: { lookup: async () => row() },
      producer: { enqueue },
      geo: () => {
        throw new Error('private IP');
      },
      onEmissionFailure: failed,
    });
    expect(
      await service.resolve(
        'Example',
        '192.0.2.1',
        'https://www.example.invalid/path?token=secret',
      ),
    ).toBe('https://example.invalid/');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(failed).toHaveBeenCalledOnce();
    expect(enqueue.mock.calls[0]![0]).toMatchObject({
      countryCode: 'ZZ',
      referrerHost: 'example.invalid',
    });
    expect(JSON.stringify(enqueue.mock.calls[0]![0])).not.toContain('192.0.2.1');
    expect(JSON.stringify(enqueue.mock.calls[0]![0])).not.toContain('secret');
  });
});
