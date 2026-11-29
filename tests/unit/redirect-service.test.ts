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
  it('fails closed on delayed older read after a newer observation', async () => {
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
    expect(await service.resolve('Example', '192.0.2.1')).toBe('https://example.invalid/');
    release(row('1'));
    await expect(delayed).rejects.toMatchObject({ statusCode: 503, code: 'INTERNAL' });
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
