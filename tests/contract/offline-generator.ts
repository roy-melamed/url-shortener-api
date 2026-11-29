import Fastify, { type FastifyInstance, type FastifySchema, type HTTPMethods } from 'fastify';
import swagger from '@fastify/swagger';
import SwaggerParser from '@apidevtools/swagger-parser';
import { generateKeyPairSync } from 'node:crypto';
import { buildRuntimeApp } from '../../src/platform/http-runtime.ts';
import { runtimeFixtureEnvironment } from '../helpers/http-runtime-environment.ts';

export type Captured = { method: HTTPMethods; url: string; schema: FastifySchema };

/** Canonical object key ordering makes snapshots stable across registration order. */
export function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, canonical(item)]),
    );
  return value;
}

/** Capture the real runtime's inert `x-contract` route-schema extensions. */
export async function generateRuntimeOpenApi(
  mutate?: (route: Captured) => void,
  profile: 'default' | 'accounts' = 'default',
) {
  const routes: Captured[] = [];
  const missing: string[] = [];
  const instrument = (app: FastifyInstance) => {
    app.addHook('onRoute', (route) => {
      const schema = route.schema as (FastifySchema & { 'x-contract'?: FastifySchema }) | undefined;
      for (const method of Array.isArray(route.method) ? route.method : [route.method]) {
        if (!schema?.['x-contract']) missing.push(`${method} ${route.url}`);
        else {
          const captured = {
            method,
            url: route.url,
            schema: structuredClone(schema['x-contract']),
          };
          mutate?.(captured);
          routes.push(captured);
        }
      }
    });
  };
  const keys =
    profile === 'accounts' ? generateKeyPairSync('rsa', { modulusLength: 2048 }) : undefined;
  const environment = runtimeFixtureEnvironment(
    keys
      ? {
          JWT_PUBLIC_KEY_PEM: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        }
      : {},
  );
  const accountOptions = keys
    ? {
        privateKeyPem: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        mailFrom: 'fixture@example.invalid',
        verificationEndpoint: 'https://short.example.invalid/v1/auth/emails/verify',
        mailTimeoutMs: 1000,
        mailTransport: {
          sendMail: async () => {
            throw new Error('Offline generator cannot send mail.');
          },
        },
        emailTokenTtlMs: 60_000,
        refreshTokenTtlMs: 120_000,
      }
    : undefined;
  const { app } = buildRuntimeApp(environment, instrument, accountOptions);
  try {
    await app.ready();
    if (missing.length)
      throw new Error(`Runtime contract schemas missing: ${missing.sort().join(', ')}`);
  } finally {
    await app.close();
  }
  const doc = Fastify({ exposeHeadRoutes: false });
  doc.register(swagger, {
    exposeHeadRoutes: true,
    openapi: {
      openapi: '3.0.3',
      info: {
        title:
          profile === 'accounts'
            ? 'URL Shortener API — account-enabled profile'
            : 'URL Shortener API',
        version: '1.0.0',
      },
      components: {
        securitySchemes: {
          jwtBearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
          apiKeyBearer: {
            type: 'http',
            scheme: 'bearer',
            description: 'An owner API key carried as a Bearer token.',
          },
        },
      },
    },
  });
  doc.register(async (api) => {
    for (const route of routes) api.route({ ...route, handler: async () => undefined });
  });
  try {
    await doc.ready();
    const document = doc.swagger();
    for (const route of routes) {
      const path = route.url.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
      const method = route.method.toLowerCase();
      const operation = (
        document.paths as Record<
          string,
          Record<string, { responses: Record<string, { content?: unknown; headers?: object }> }>
        >
      )[path]![method]!;
      const metadata = (
        route.schema as FastifySchema & {
          'x-output': Record<string, { headers: object; content?: unknown }>;
        }
      )['x-output'];
      for (const [status, response] of Object.entries(operation.responses)) {
        const projection = metadata[status];
        if (projection && Object.keys(projection.headers).length)
          response.headers = projection.headers;
        if (projection?.content) response.content = projection.content;
        if (method === 'head' || status === '204' || status === '302') delete response.content;
      }
      delete (operation as unknown as Record<string, unknown>)['x-output'];
    }
    const actual = Object.entries(document.paths ?? {})
      .flatMap(([path, item]) =>
        Object.keys(item ?? {}).map((method) => `${method.toUpperCase()} ${path}`),
      )
      .sort();
    const expected = routes
      .map((route) => `${route.method} ${route.url.replace(/:([A-Za-z0-9_]+)/g, '{$1}')}`)
      .sort();
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      throw new Error('OpenAPI route inventory does not match the shared runtime.');
    await SwaggerParser.validate(document, { resolve: { external: false } });
    return document;
  } finally {
    await doc.close();
  }
}
