import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('local fixture routing guards', () => {
  it.each([
    ['scripts/test-local-stream-joint.sh', 'DOCKER_HOST', 'tcp://inert.invalid:2375'],
    ['scripts/test-local-redis-fixture.sh', 'DOCKER_CONTEXT', 'inert-context'],
    ['scripts/test-local-redis-fixture.sh', 'TEST_DATABASE_URL', 'postgres://inert.invalid/db'],
    [
      'scripts/test-local-stream-joint.sh',
      'TEST_ACCOUNT_DATABASE_URL',
      'postgres://inert.invalid/db',
    ],
    ['scripts/test-local-redis-fixture.sh', 'TEST_ACCOUNT_MAILHOG', 'http://inert.invalid'],
  ])('rejects inherited routing before daemon use: %s %s', (script, name, value) => {
    const result = spawnSync('/bin/bash', [script], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: '/tmp/opencode', [name]: value },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Refusing inherited');
    expect(result.stderr).not.toContain(value);
  });
});
