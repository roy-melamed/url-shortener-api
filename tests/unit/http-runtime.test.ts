import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildRuntimeApp } from '../../src/platform/http-runtime.ts';
import { JoseAccessTokenVerifier } from '../../src/auth/crypto.ts';
import { boundedMailTransport } from '../../src/platform/verification-mail.ts';
import {
  runtimeFixtureEnvironment,
  runtimeFixtureTokens,
} from '../helpers/http-runtime-environment.ts';

afterEach(() => {
  vi.restoreAllMocks();
});
describe('production HTTP runtime composition', () => {
  it('bounds nonsettling injected mail and clears timers on timeout and success', async () => {
    const message = {
      from: 'test@example.invalid',
      to: 'user@example.invalid',
      subject: 'test',
      text: 'test',
    };
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const stuck = boundedMailTransport(
        {
          sendMail: async (_message, supplied) => {
            signal = supplied;
            return new Promise(() => {});
          },
        },
        20,
      );
      const pending = stuck.sendMail(message);
      const rejected = expect(pending).rejects.toThrow('Verification delivery timed out.');
      await vi.advanceTimersByTimeAsync(20);
      await rejected;
      expect(signal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      const successful = boundedMailTransport({ sendMail: async () => undefined }, 20);
      await successful.sendMail(message);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it('requires consistent explicitly supplied account dependencies before database access', async () => {
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const undersized = generateKeyPairSync('rsa', { modulusLength: 1024 });
    const env = runtimeFixtureEnvironment({
      JWT_PUBLIC_KEY_PEM: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    });
    const options = {
      privateKeyPem: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      mailTransport: { sendMail: async () => undefined },
      mailTimeoutMs: 1000,
      mailFrom: 'test@example.invalid',
      verificationEndpoint: 'https://short.example.invalid/v1/auth/emails/verify',
      emailTokenTtlMs: 60_000,
      refreshTokenTtlMs: 120_000,
    };
    const connect = vi.spyOn(Pool.prototype, 'connect');
    for (const bad of [
      {
        ...options,
        privateKeyPem: other.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      },
      { ...options, privateKeyPem: 'broken-secret' },
      { ...options, mailFrom: '' },
      { ...options, verificationEndpoint: 'https://other.invalid/v1/auth/emails/verify' },
      { ...options, emailTokenTtlMs: 0 },
      { ...options, mailTransport: {} },
      { ...options, mailTimeoutMs: 0 },
      { ...options, mailTimeoutMs: 5001 },
    ]) {
      expect(() => buildRuntimeApp(env, undefined, bad as typeof options)).toThrow(
        'Invalid explicit password-account configuration.',
      );
    }
    expect(connect).not.toHaveBeenCalled();
    const undersizedEnv = runtimeFixtureEnvironment({
      JWT_PUBLIC_KEY_PEM: undersized.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    });
    expect(() =>
      buildRuntimeApp(undersizedEnv, undefined, {
        ...options,
        privateKeyPem: undersized.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      }),
    ).toThrow('Invalid explicit password-account configuration.');
    const routes = [
      'POST /v1/users',
      'POST /v1/auth/sessions',
      'POST /v1/auth/tokens/refresh',
      'POST /v1/auth/emails/verify',
      'DELETE /v1/me',
    ];
    const disabledRoutes: string[] = [];
    const enabledRoutes: string[] = [];
    const observe = (target: string[]) => (app: import('fastify').FastifyInstance) => {
      app.addHook('onRoute', (route) => {
        for (const method of Array.isArray(route.method) ? route.method : [route.method])
          target.push(`${method} ${route.url}`);
      });
    };
    const disabled = buildRuntimeApp(env, observe(disabledRoutes));
    expect(
      (
        await disabled.app.inject({
          method: 'POST',
          url: '/v1/users',
          payload: { email: 'test@example.invalid', password: 'fixture-password' },
        })
      ).statusCode,
    ).toBe(404);
    for (const route of routes) expect(disabledRoutes).not.toContain(route);
    await disabled.app.close();
    const enabled = buildRuntimeApp(env, observe(enabledRoutes), options);
    expect(
      (await enabled.app.inject({ method: 'POST', url: '/v1/users', payload: {} })).statusCode,
    ).toBe(400);
    for (const route of routes) expect(enabledRoutes).toContain(route);
    expect(connect).not.toHaveBeenCalled();
    await enabled.app.close();
  });
  it('registers real routes with lazy real persistence, no anonymous DB access, and owned pool shutdown', async () => {
    const query = vi.spyOn(Pool.prototype, 'query'),
      connect = vi.spyOn(Pool.prototype, 'connect'),
      end = vi.spyOn(Pool.prototype, 'end');
    const { app, config } = buildRuntimeApp(runtimeFixtureEnvironment());
    try {
      expect(config.nodeEnv).toBe('test');
      const response = await app.inject({
        method: 'POST',
        url: '/v1/links',
        payload: { destinationUrl: 'https://destination.invalid/' },
        headers: { 'x-request-id': 'runtime-unit' },
      });
      expect(response.statusCode).toBe(401);
      expect(response.json().error).toMatchObject({
        code: 'UNAUTHENTICATED',
        requestId: 'runtime-unit',
      });
      expect((await app.inject({ url: '/healthz' })).statusCode).toBe(200);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/v1/links',
            payload: { destinationUrl: 'https://destination.invalid/' },
            headers: { authorization: 'Bearer forged', 'x-user-id': 'forged-user' },
          })
        ).statusCode,
      ).toBe(401);
      expect(query).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
      expect(end).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
    expect(end).toHaveBeenCalledTimes(1);
  });
  it('redacts idle pool failures instead of logging driver/credential details', async () => {
    const on = vi.spyOn(Pool.prototype, 'on');
    const { app } = buildRuntimeApp(runtimeFixtureEnvironment());
    try {
      const log = vi.spyOn(app.log, 'error');
      const callback = on.mock.calls.find((call) => call[0] === 'error')![1] as (
        error: Error,
      ) => void;
      callback(new Error('private SQL/password'));
      expect(log).toHaveBeenCalledExactlyOnceWith('Database connection unavailable.');
    } finally {
      await app.close();
    }
  });
  it.each(['PUBLIC_BASE_URL', 'JWT_PUBLIC_KEY_PEM', 'JWT_ISSUER', 'JWT_AUDIENCE', 'JWT_KEY_ID'])(
    'fails closed before creating a pool if %s is missing',
    (name) => {
      const environment = runtimeFixtureEnvironment();
      delete environment[name];
      const connect = vi.spyOn(Pool.prototype, 'connect');
      expect(() => buildRuntimeApp(environment)).toThrow('Invalid HTTP runtime configuration');
      expect(connect).not.toHaveBeenCalled();
    },
  );
  it.each([
    'ftp://short.invalid',
    'https://user:private@short.invalid',
    'https://short.invalid/path',
    'https://short.invalid?query',
    'https://short.invalid#hash',
    'not-a-url',
  ])('rejects invalid origin without echoing configuration %#', (PUBLIC_BASE_URL) => {
    expect(() => buildRuntimeApp(runtimeFixtureEnvironment({ PUBLIC_BASE_URL }))).toThrow(
      'Invalid HTTP runtime configuration',
    );
  });
  it('rejects malformed, non-RSA and private PEM with fixed configuration errors', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    for (const key of [
      'PRIVATE_VALUE_NOT_A_KEY',
      ec.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      ec.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    ]) {
      expect(() => buildRuntimeApp(runtimeFixtureEnvironment({ JWT_PUBLIC_KEY_PEM: key }))).toThrow(
        'Invalid HTTP runtime configuration',
      );
    }
  });
  it('reuses strict URL-9 verification without granting the runtime signing capability', async () => {
    const env = runtimeFixtureEnvironment();
    const verifier = new JoseAccessTokenVerifier({
      publicKey: createPublicKey(env.JWT_PUBLIC_KEY_PEM!),
      issuer: env.JWT_ISSUER!,
      audience: env.JWT_AUDIENCE!,
      kid: env.JWT_KEY_ID!,
    });
    const id = '11111111-1111-4111-8111-111111111111',
      now = new Date();
    const token = await runtimeFixtureTokens.issue(id, now);
    expect(await verifier.verify(token, now)).toBe(id);
    expect(verifier).not.toHaveProperty('issue');
    await expect(verifier.verify(token, new Date(now.getTime() + 900_000))).rejects.toMatchObject({
      statusCode: 401,
    });
    await expect(verifier.verify(token.slice(0, -10) + 'xxxxxxxxxx', now)).rejects.toMatchObject({
      statusCode: 401,
    });
  });
});
