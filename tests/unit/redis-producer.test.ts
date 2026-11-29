import { createServer } from 'node:net';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { LocalRedisClickProducer } from '../../src/redirect/redis-producer.ts';

const message = {
  eventId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
  linkId: '123e4567-e89b-42d3-a456-426614174000',
  day: '2026-01-01',
  referrerHost: '(direct)',
  countryCode: 'ZZ',
};
const stream = `fixture:${'a'.repeat(32)}:clicks`;

describe('bounded local Redis producer', () => {
  it('rejects non-fixture namespaces and invalid ports before opening a connection', () => {
    expect(() => new LocalRedisClickProducer({ port: 6379, stream: 'clicks' })).toThrow();
    expect(() => new LocalRedisClickProducer({ port: 1, stream })).toThrow();
  });
  it('closes a stalled fixture socket before rejecting and never retries', async () => {
    const server = createServer();
    let connections = 0;
    let closed = false;
    server.on('connection', (socket) => {
      connections++;
      socket.resume();
      socket.on('close', () => {
        closed = true;
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Unexpected socket address.');
      const producer = new LocalRedisClickProducer({ port: address.port, stream });
      await expect(producer.enqueue(message)).rejects.toThrow('Redis append unavailable.');
      await new Promise<void>((resolve) => server.close(() => resolve()));
      expect(closed).toBe(true);
      expect(connections).toBe(1);
      expect(producer.metrics).toEqual({ confirmed: 0, failed: 1 });
    } finally {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 5000);
});
