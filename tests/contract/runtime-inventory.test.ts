import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { buildRuntimeApp } from '../../src/platform/http-runtime.ts';
import { runtimeFixtureEnvironment } from '../helpers/http-runtime-environment.ts';

const wired = [
  'DELETE /v1/auth/api-keys/:id',
  'DELETE /v1/links/:id',
  'GET /:slug',
  'GET /healthz',
  'GET /readyz',
  'GET /v1/auth/api-keys',
  'GET /v1/links',
  'GET /v1/links/:id',
  'GET /v1/links/:id/analytics',
  'GET /v1/links/:id/qr',
  'HEAD /:slug',
  'HEAD /healthz',
  'HEAD /readyz',
  'HEAD /v1/auth/api-keys',
  'HEAD /v1/links',
  'HEAD /v1/links/:id',
  'HEAD /v1/links/:id/analytics',
  'HEAD /v1/links/:id/qr',
  'PATCH /v1/links/:id',
  'POST /v1/auth/api-keys',
  'POST /v1/links',
  'PUT /v1/links/:id/disabled',
];

function matchesInventory(actual: string[]): void {
  expect([...actual].sort()).toEqual(wired);
}

describe('shared-runtime route inventory', () => {
  it('records only actually wired routes and detects added, missing or changed routes', async () => {
    const routes: string[] = [];
    const instrument = (app: FastifyInstance) => {
      app.addHook('onRoute', (route) => {
        for (const method of Array.isArray(route.method) ? route.method : [route.method])
          routes.push(`${method} ${route.url}`);
      });
    };
    const { app } = buildRuntimeApp(runtimeFixtureEnvironment(), instrument);
    try {
      await app.ready();
      matchesInventory(routes);
      expect(routes).not.toContain('POST /v1/users');
      expect(routes).not.toContain('POST /v1/auth/sessions');
      expect(() => matchesInventory([...routes, 'POST /v1/users'])).toThrow();
      expect(() => matchesInventory(routes.filter((route) => route !== 'GET /v1/links'))).toThrow();
    } finally {
      await app.close();
    }
  });
});
