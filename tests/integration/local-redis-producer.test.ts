import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { LocalRedisClickProducer } from '../../src/redirect/redis-producer.ts';
import { RedirectService, type ClickMessage } from '../../src/redirect/service.ts';
import { registerRedirectRoutes } from '../../src/redirect/routes.ts';
import { ulid } from '../../src/platform/ulid.ts';

const enabled = !!process.env.TEST_LOCAL_REDIS_CONTAINER;
const suite = enabled ? describe : describe.skip;

suite('owned disposable Redis producer', () => {
  it('appends the exact synthetic wire fields on the verified loopback fixture', async () => {
    execFileSync('/bin/bash', ['scripts/local-fixture-guard.sh']);
    const owner = process.env.TEST_LOCAL_REDIS_OWNER ?? '';
    const id = process.env.TEST_LOCAL_REDIS_CONTAINER ?? '';
    const port = Number(process.env.TEST_LOCAL_REDIS_PORT);
    if (!/^[a-f0-9]{32}$/.test(owner) || !/^[a-f0-9]{64}$/.test(id))
      throw new Error('Invalid fixture ownership proof.');
    const docker = (args: string[]) =>
      execFileSync('/usr/bin/docker', ['--host', 'unix:///run/docker.sock', ...args], {
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin', HOME: '/tmp/opencode' },
      });
    const [info] = JSON.parse(docker(['inspect', id]));
    const command = info.Config.Cmd as string[];
    const hasPair = (name: string, value: string) =>
      command.some((part, index) => part === name && command[index + 1] === value);
    if (
      info.Config.Labels['url-local-fixture'] !== owner ||
      info.Config.Image !==
        'redis@sha256:02419de7eddf55aa5bcf49efb74e88fa8d931b4d77c07eff8a6b2144472b6952' ||
      info.State.Running !== true ||
      info.Mounts.length !== 0 ||
      !info.HostConfig.Tmpfs?.['/data'] ||
      info.HostConfig.NetworkMode !== 'host' ||
      !hasPair('--bind', '127.0.0.1') ||
      !hasPair('--port', String(port)) ||
      !docker(['logs', id]).includes('Ready to accept connections')
    )
      throw new Error('Unowned or non-loopback Redis fixture.');
    const stream = `fixture:${owner}:clicks`;
    const producer = new LocalRedisClickProducer({ port, stream });
    const message = {
      eventId: ulid(Date.now()),
      linkId: randomUUID(),
      day: new Date().toISOString().slice(0, 10),
      referrerHost: 'example.invalid',
      countryCode: 'ZZ',
    };
    await producer.enqueue(message);
    expect(producer.metrics).toEqual({ confirmed: 1, failed: 0 });
    const client = createClient({ socket: { host: '127.0.0.1', port, reconnectStrategy: false } });
    client.on('error', () => {});
    try {
      await client.connect();
      const entries = await client.xRange(stream, '-', '+');
      expect(entries).toHaveLength(1);
      expect({ ...entries[0]!.message }).toEqual(message);

      const pending: Promise<void>[] = [];
      const redirect = new RedirectService({
        store: {
          lookup: async (slug) =>
            slug === 'fixture'
              ? {
                  id: message.linkId,
                  revision: '1',
                  disabled: false,
                  expires_at: null,
                  destination: 'https://destination.example.invalid/',
                }
              : null,
        },
        producer: {
          enqueue: (click: ClickMessage) => {
            const work = producer.enqueue(click);
            pending.push(work);
            return work;
          },
        },
      });
      const app = Fastify();
      registerRedirectRoutes(app, redirect);
      try {
        for (const method of ['GET', 'HEAD'] as const) {
          const response = await app.inject({
            method,
            url: '/fixture',
            headers: { referer: 'https://www.example.invalid/private?token=secret' },
          });
          expect(response.statusCode).toBe(302);
          expect(response.headers['cache-control']).toBe('no-store');
        }
        expect((await app.inject({ url: '/absent' })).statusCode).toBe(404);
        await Promise.all(pending);
        const all = await client.xRange(stream, '-', '+');
        expect(all).toHaveLength(3);
        const redirects = all.slice(1).map((entry) => ({ ...entry.message }));
        expect(redirects[0]!.eventId).not.toBe(redirects[1]!.eventId);
        for (const click of redirects) {
          expect(Object.keys(click).sort()).toEqual([
            'countryCode',
            'day',
            'eventId',
            'linkId',
            'referrerHost',
          ]);
          expect(click).toMatchObject({
            linkId: message.linkId,
            referrerHost: 'example.invalid',
            countryCode: 'ZZ',
          });
          expect(JSON.stringify(click)).not.toContain('secret');
          expect(JSON.stringify(click)).not.toContain('private');
        }
      } finally {
        await app.close();
      }
    } finally {
      if (client.isReady) await client.del(stream);
      if (client.isOpen) client.destroy();
    }
  });
});
