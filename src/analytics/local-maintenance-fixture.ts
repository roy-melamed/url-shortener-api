import { execFileSync } from 'node:child_process';
import { Pool } from 'pg';
import { AnalyticsMaintenance } from './maintenance.ts';
import { LocalMaintenanceScheduler } from './local-maintenance-scheduler.ts';

export interface DisposableMaintenanceTarget {
  containerId: string;
  owner: string;
  databaseUrl: string;
  schema: string;
}

/** Reject unknown targets before inspecting or connecting. */
function verify(target: DisposableMaintenanceTarget): void {
  if (
    !/^[a-f0-9]{64}$/.test(target.containerId) ||
    !/^[a-f0-9]{32}$/.test(target.owner) ||
    !/^account_fixture_[a-f0-9]{32}$/.test(target.schema)
  )
    throw new Error('Invalid maintenance fixture.');
  let url: URL;
  try {
    url = new URL(target.databaseUrl);
  } catch {
    throw new Error('Invalid maintenance fixture.');
  }
  if (
    url.protocol !== 'postgres:' ||
    url.hostname !== '127.0.0.1' ||
    url.username !== 'postgres' ||
    url.password ||
    url.pathname !== '/account_auth_test' ||
    url.search ||
    url.hash ||
    !/^[1-9]\d{0,4}$/.test(url.port) ||
    Number(url.port) > 65535
  )
    throw new Error('Invalid maintenance fixture.');
  execFileSync('/bin/bash', ['scripts/local-fixture-guard.sh'], { stdio: 'ignore' });
  const [info] = JSON.parse(
    execFileSync(
      '/usr/bin/docker',
      ['--host', 'unix:///run/docker.sock', 'inspect', target.containerId],
      { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: '/tmp/opencode' } },
    ),
  );
  const binding = info.NetworkSettings.Ports['5432/tcp'];
  if (
    info.Config.Labels['url-local-pg'] !== target.owner ||
    info.Config.Image !==
      'postgres@sha256:0cefaabd882e42bcb2a2f3dc56d3ce4770560ba62fd7f197f1a2e008fd5731ab' ||
    !info.State.Running ||
    info.Mounts.length !== 0 ||
    !info.HostConfig.Tmpfs?.['/var/lib/postgresql/data'] ||
    binding?.length !== 1 ||
    binding[0].HostIp !== '127.0.0.1' ||
    Number(binding[0].HostPort) !== Number(url.port)
  )
    throw new Error('Unverified maintenance fixture.');
}

/** No .env or ambient endpoint is read; opt-in false performs no I/O. */
export function createFixtureMaintenance(options: {
  enabled?: boolean;
  target: DisposableMaintenanceTarget;
  clock?: () => Date;
  timers?: ConstructorParameters<typeof LocalMaintenanceScheduler>[0]['timers'];
  report: ConstructorParameters<typeof LocalMaintenanceScheduler>[0]['report'];
  onError: (error: unknown) => void;
}): { scheduler: LocalMaintenanceScheduler; close: () => Promise<void> } | null {
  if (options.enabled !== true) return null;
  const target = Object.freeze({ ...options.target });
  verify(target);
  const pool = new Pool({
    connectionString: target.databaseUrl,
    options: `-c search_path=${target.schema} -c TimeZone=UTC`,
    ssl: false,
    max: 1,
    connectionTimeoutMillis: 1000,
  });
  const guarded = {
    connect: () => {
      verify(target);
      return pool.connect();
    },
  } as Pick<Pool, 'connect'>;
  const scheduler = new LocalMaintenanceScheduler({
    maintenance: new AnalyticsMaintenance(guarded, target.schema),
    clock: options.clock,
    timers: options.timers,
    report: options.report,
    onError: options.onError,
  });
  return {
    scheduler,
    close: async () => {
      scheduler.stop();
      await pool.end();
    },
  };
}
