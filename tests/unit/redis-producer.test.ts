import { createServer } from 'node:net';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { LocalRedisClickProducer } from '../../src/redirect/redis-producer.ts';
import { RedirectService } from '../../src/redirect/service.ts';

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
  it('does not write when connect arrives at the monotonic deadline before the timer', async () => {
    const server = createServer();
    let bytes = 0;
    server.on('connection', (socket) => {
      socket.on('data', (data) => {
        bytes += data.length;
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Unexpected socket address.');
      let now = 0;
      const producer = new LocalRedisClickProducer({
        port: address.port,
        stream,
        monotonic: () => now,
      });
      const result = producer.enqueue(message);
      now = 1000;
      await expect(result).rejects.toThrow('Redis append unavailable.');
      await new Promise<void>((resolve) => server.close(() => resolve()));
      expect(bytes).toBe(0);
      expect(producer.metrics).toEqual({ confirmed: 0, failed: 1 });
    } finally {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 5000);
  it('rejects a reply at the monotonic deadline even before the timer is delivered', async () => {
    let now = 0;
    const server = createServer((socket) => {
      socket.on('data', () => {
        now = 1000;
        socket.write('$3\r\n1-0\r\n');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Unexpected socket address.');
      const producer = new LocalRedisClickProducer({
        port: address.port,
        stream,
        monotonic: () => now,
      });
      await expect(producer.enqueue(message)).rejects.toThrow('Redis append unavailable.');
      expect(producer.metrics).toEqual({ confirmed: 0, failed: 1 });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 5000);
  it('bounds actual stalled sockets to 128 and recovers without affecting redirects', async () => {
    const server = createServer();
    let connections = 0;
    let active = 0;
    let peak = 0;
    let respond = false;
    server.on('connection', (socket) => {
      connections++;
      active++;
      peak = Math.max(peak, active);
      socket.on('close', () => {
        active--;
      });
      socket.on('error', () => {});
      socket.on('data', () => {
        if (respond) socket.write('$3\r\n1-0\r\n');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Unexpected socket address.');
      const producer = new LocalRedisClickProducer({ port: address.port, stream });
      const tasks: Promise<void>[] = [];
      let failures = 0;
      const service = new RedirectService({
        store: {
          lookup: async () => ({
            id: message.linkId,
            revision: '1',
            expires_at: null,
            disabled: false,
            destination: 'https://destination.example.invalid/',
          }),
        },
        producer: {
          enqueue: (click) => {
            const task = producer.enqueue(click);
            tasks.push(task);
            return task;
          },
        },
        onEmissionFailure: () => {
          failures++;
        },
      });
      for (let i = 0; i < 129; i++)
        expect(await service.resolve('Fixture', '192.0.2.1')).toBe(
          'https://destination.example.invalid/',
        );
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(tasks).toHaveLength(128);
      expect(failures).toBe(1);
      await Promise.allSettled(tasks);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(peak).toBeLessThanOrEqual(128);
      expect(connections).toBeLessThanOrEqual(128);
      expect(producer.metrics).toEqual({ confirmed: 0, failed: 128 });
      expect(failures).toBe(129);
      respond = true;
      expect(await service.resolve('Fixture', '192.0.2.1')).toBe(
        'https://destination.example.invalid/',
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(tasks).toHaveLength(129);
      await tasks[128];
      expect(producer.metrics.confirmed).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 10_000);
});
