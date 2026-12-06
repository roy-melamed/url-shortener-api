// Run with node tests/replay_herdr_blocked.mjs /path/to/herdr-tui-session.js.
// Exercise the installed OpenCode v2 callback with a private socket and fake session.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import console from 'node:console';
import { mkdtemp, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { pathToFileURL } from 'node:url';

const pluginPath = process.argv[2];
assert.ok(pluginPath, 'pass the installed OpenCode TUI integration path');
const directory = await mkdtemp(path.join(tmpdir(), 'herdr-replay-'));
const sessionID = 'ses_fixture_michael';
const reports = [];
const attemptedLaunches = [];
// Capture attempts before loading the plugin. Never start a command on replay.
for (const method of [
  'spawn',
  'spawnSync',
  'exec',
  'execSync',
  'execFile',
  'execFileSync',
  'fork',
]) {
  childProcess[method] = () => {
    attemptedLaunches.push(method);
    throw new Error('process launch intercepted during replay');
  };
}
syncBuiltinESMExports();
const socketPath = path.join(directory, 'capture.sock');
let acknowledgeBlocked;
const blocked = new Promise((resolve) => {
  acknowledgeBlocked = resolve;
});
const server = net.createServer((socket) => {
  socket.setEncoding('utf8');
  let input = '';
  socket.on('data', (chunk) => {
    input += chunk;
    if (!input.endsWith('\n')) return;
    const { method, params } = JSON.parse(input);
    assert.equal(params.agent_session_id, sessionID);
    reports.push({ method, state: params.state });
    socket.end('ok\n');
    if (params.state === 'blocked') acknowledgeBlocked();
  });
});
let dispose;
let timeout;
try {
  await new Promise((resolve, reject) => server.once('error', reject).listen(socketPath, resolve));
  process.env.HERDR_ENV = '1';
  process.env.HERDR_PANE_ID = 'fixture-pane';
  process.env.HERDR_SOCKET_PATH = socketPath;
  const { default: plugin } = await import(pathToFileURL(path.resolve(pluginPath)).href);
  let receive;
  dispose = plugin.setup({
    data: {
      session: {
        get: (id) => (id === sessionID ? { id } : undefined),
        family: () => [],
        status: () => 'running',
        permission: { list: () => [] },
        form: { list: () => [] },
      },
      listen(callback) {
        receive = callback;
        return () => {};
      },
    },
    ui: { router: { current: () => ({ type: 'session', sessionID }) } },
  });
  receive({
    details: {
      type: 'session.execution.failed',
      data: {
        sessionID,
        error: { type: 'provider.content-filter' },
      },
    },
  });
  await Promise.race([
    blocked,
    new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('missing blocked report')), 3000);
    }),
  ]);
  console.log(JSON.stringify({ reports, attemptedLaunches }));
} finally {
  clearTimeout(timeout);
  dispose?.();
  await new Promise((resolve) => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
