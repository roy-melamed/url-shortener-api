import { readFile } from 'node:fs/promises';
import SwaggerParser from '@apidevtools/swagger-parser';
import { describe, expect, it } from 'vitest';
import { canonical, generateRuntimeOpenApi } from './offline-generator.ts';

describe('offline OpenAPI contract', () => {
  it('generates a validated deterministic snapshot from actual shared-runtime route schemas', async () => {
    const generated = canonical(
      await generateRuntimeOpenApi(
        process.env.OPENAPI_TEST_READINESS_DRIFT === '1'
          ? (route) => {
              if (route.method !== 'GET' || route.url !== '/readyz') return;
              const schema = route.schema as {
                response: { '200': { properties: { status: { enum: string[] } } } };
              };
              schema.response['200'].properties.status.enum = ['intentional-drift'];
            }
          : process.env.OPENAPI_TEST_DRIFT === '1'
            ? (route) => {
                if (route.method !== 'GET' || route.url !== '/v1/links/:id/analytics') return;
                const schema = route.schema as {
                  response: { '200': { properties: { totalClicks: { type: string } } } };
                };
                schema.response['200'].properties.totalClicks.type = 'integer';
              }
            : undefined,
      ),
    ) as Record<string, unknown>;
    const expected = JSON.parse(await readFile('tests/contract/openapi.json', 'utf8'));
    expect(generated).toEqual(expected);
    expect(Object.keys(generated.paths as object)).not.toContain('/v1/users');
  });
  it('rejects an invalid OpenAPI document without resolving external references', async () => {
    const document = await generateRuntimeOpenApi();
    const broken = structuredClone(document) as unknown as { info?: unknown };
    delete broken.info;
    await expect(
      SwaggerParser.validate(broken as never, { resolve: { external: false } }),
    ).rejects.toThrow();
  });
  it('projects captured QR media metadata and detects its drift', async () => {
    const expected = JSON.parse(await readFile('tests/contract/openapi.json', 'utf8'));
    const mutated = canonical(
      await generateRuntimeOpenApi((route) => {
        if (route.method !== 'GET' || route.url !== '/v1/links/:id/qr') return;
        const metadata = route.schema as { response: { '200': { description?: string } } };
        metadata.response['200'].description = 'intentional QR drift';
      }),
    );
    expect(mutated).not.toEqual(expected);
    const result = mutated as {
      paths: Record<
        string,
        {
          get: {
            responses: { '200': { content: { 'image/png': { schema: { description: string } } } } };
          };
        }
      >;
    };
    expect(
      result.paths['/v1/links/{id}/qr']!.get.responses['200'].content['image/png'].schema
        .description,
    ).toBe('intentional QR drift');
  });
});
