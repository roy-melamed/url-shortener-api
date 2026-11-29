import Fastify, { type FastifyInstance, type FastifySchema, type HTTPMethods } from 'fastify';
import swagger from '@fastify/swagger';
import SwaggerParser from '@apidevtools/swagger-parser';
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
export async function generateRuntimeOpenApi(mutate?: (route: Captured) => void) {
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
  const { app } = buildRuntimeApp(runtimeFixtureEnvironment(), instrument);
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
      info: { title: 'URL Shortener API', version: '1.0.0' },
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
    for (const [path, item] of Object.entries(document.paths ?? {})) {
      for (const [method, raw] of Object.entries(item ?? {})) {
        const operation = raw as {
          responses?: Record<string, { content?: unknown; headers?: object }>;
        };
        for (const [status, response] of Object.entries(operation.responses ?? {})) {
          if (method === 'head' || status === '204' || status === '302') delete response.content;
          if (status === '302') response.headers = { Location: { schema: { type: 'string' } } };
          if (status === '429')
            response.headers = { 'Retry-After': { schema: { type: 'string' } } };
          const noStore =
            path === '/{slug}' ||
            path.startsWith('/v1/auth/api-keys') ||
            (path === '/v1/links' && method === 'post') ||
            (path.endsWith('/analytics') && ['200', '403', '404', '503'].includes(status)) ||
            (path.endsWith('/qr') && status === '200');
          if (noStore)
            response.headers = {
              ...response.headers,
              'Cache-Control': { schema: { type: 'string' }, description: 'no-store' },
            };
          if (path.endsWith('/qr') && status === '200')
            response.headers = {
              ...response.headers,
              'Content-Disposition': { schema: { type: 'string' } },
            };
        }
        if (path === '/v1/links/{id}/qr' && method === 'get' && operation.responses?.['200']) {
          operation.responses['200'].content = {
            'image/png': { schema: { type: 'string', format: 'binary' } },
            'image/svg+xml': { schema: { type: 'string' } },
          };
        }
      }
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
