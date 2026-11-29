import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { canonical, generateRuntimeOpenApi } from './offline-generator.ts';

const execute = promisify(execFile);

describe('account-enabled offline OpenAPI profile', () => {
  it('matches the deterministic captured snapshot, preserving default inventory and readiness', async () => {
    const generated = canonical(
      await generateRuntimeOpenApi(
        process.env.OPENAPI_ACCOUNTS_TEST_DRIFT === '1'
          ? (route) => {
              if (route.method !== 'POST' || route.url !== '/v1/auth/sessions') return;
              const schema = route.schema as {
                response: { '200': { properties: { expiresIn: { enum: number[] } } } };
              };
              schema.response['200'].properties.expiresIn.enum = [901];
            }
          : undefined,
        'accounts',
      ),
    ) as { paths: Record<string, Record<string, unknown>> };
    const expected = JSON.parse(await readFile('tests/contract/openapi.accounts.json', 'utf8'));
    expect(generated).toEqual(expected);
    const base = canonical(await generateRuntimeOpenApi()) as {
      paths: Record<string, Record<string, unknown>>;
    };
    for (const [path, method] of [
      ['/v1/users', 'post'],
      ['/v1/auth/sessions', 'post'],
      ['/v1/auth/tokens/refresh', 'post'],
      ['/v1/auth/emails/verify', 'post'],
      ['/v1/me', 'delete'],
    ] as const) {
      expect(generated.paths[path]?.[method]).toBeDefined();
      expect(base.paths[path]?.[method]).toBeUndefined();
    }
    expect(generated.paths['/v1/me']?.get).toBeUndefined();
    expect(generated.paths['/readyz']).toEqual(base.paths['/readyz']);
    expect(JSON.stringify(generated)).not.toContain('PRIVATE KEY');
    expect(JSON.stringify(generated)).not.toContain('fixture@example.invalid');
  });

  it('generates both snapshots with network dialing disabled', async () => {
    const code = `import { Socket } from 'node:net'; import dgram from 'node:dgram'; import dns from 'node:dns'; const deny = () => { throw new Error('Network disabled'); }; Socket.prototype.connect = deny; dgram.Socket.prototype.send = deny; dns.lookup = deny; dns.resolve = deny; process.argv = [process.execPath, 'scripts/generate-openapi.ts', ...process.argv.slice(1)]; await import('./scripts/generate-openapi.ts');`;
    for (const [args, file] of [
      [[], 'tests/contract/openapi.json'],
      [['--accounts'], 'tests/contract/openapi.accounts.json'],
    ] as const) {
      const { stdout } = await execute(
        process.execPath,
        [
          '--experimental-strip-types',
          '--disable-warning=ExperimentalWarning',
          '--input-type=module',
          '-e',
          code,
          '--',
          ...args,
        ],
        { maxBuffer: 4_000_000, timeout: 20_000 },
      );
      expect(stdout).toBe(await readFile(file, 'utf8'));
    }
  }, 30_000);
});
