import { readFile } from 'node:fs/promises';
import { Ajv } from 'ajv';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { loadConfig } from '../../src/platform/config.ts';
import { canonical, generateRuntimeOpenApi } from './offline-generator.ts';

describe('readiness wire and offline contract parity', () => {
  it('validates observed 200/503 JSON and bodyless HEAD without exposing diagnostics', async () => {
    let ready = true;
    const app = buildApp({
      config: loadConfig({ DATABASE_URL: 'fixture-only', LOG_LEVEL: 'silent' }),
      readiness: async () => ready,
    });
    const doc = await generateRuntimeOpenApi();
    const paths = doc.paths as Record<
      string,
      Record<
        string,
        { responses: Record<string, { content?: Record<string, { schema: object }> }> }
      >
    >;
    const ajv = new Ajv({ strict: false });
    try {
      for (const status of [200, 503]) {
        ready = status === 200;
        const response = await app.inject({ url: '/readyz' });
        expect(response.statusCode).toBe(status);
        expect(response.headers['content-type']).toMatch(/^application\/json(?:;|$)/);
        const schema =
          paths['/readyz']!.get!.responses[String(response.statusCode)]!.content![
            'application/json'
          ]!.schema;
        const valid = ajv.compile(schema);
        expect(valid(response.json()), JSON.stringify(valid.errors)).toBe(true);
        expect(response.body).not.toContain('fixture-only');
        const head = await app.inject({ method: 'HEAD', url: '/readyz' });
        expect(head.statusCode).toBe(status);
        expect(head.body).toBe('');
        expect(paths['/readyz']!.head!.responses[String(status)]!.content).toBeUndefined();
      }
      expect((await app.inject({ url: '/healthz' })).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('detects a captured readiness status schema drift', async () => {
    const expected = JSON.parse(await readFile('tests/contract/openapi.json', 'utf8'));
    const generated = canonical(
      await generateRuntimeOpenApi((route) => {
        if (route.method !== 'GET' || route.url !== '/readyz') return;
        const schema = route.schema as {
          response: { '200': { properties: { status: { enum: string[] } } } };
        };
        schema.response['200'].properties.status.enum = ['drift'];
      }),
    );
    expect(generated).not.toEqual(expected);
    expect(JSON.stringify(generated)).toContain('drift');
  });
});
