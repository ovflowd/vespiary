import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { get } from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { describe, it } from 'node:test';

/** @import { AddressInfo } from 'node:net' */

const FIXTURE = join(import.meta.dirname, 'fixtures', 'activated-daemon.mjs');

/*
 * Stands in for systemd and vespiary.socket: the shell holds the listening
 * socket as descriptor 3 without ever accepting on it, and starts the daemon
 * fixture twice in a row, each time with LISTEN_FDS=1 and LISTEN_PID set to
 * the daemon's own pid.
 */
const SYSTEMD = `for run in 1 2; do sh -c 'LISTEN_PID=$$ exec "$0" "$1"' "$0" "$1"; done`;

/**
 * GET /healthz on a fresh connection, so none kept alive from an earlier
 * request reaches a daemon that is stopping.
 *
 * @param {number} port - The daemon's port
 * @returns {Promise<number | undefined>} The status code
 */
const healthz = async port => {
  const request = get({
    host: '127.0.0.1',
    port,
    path: '/healthz',
    agent: false,
  });
  const [response] = await once(request, 'response');
  response.resume();
  return response.statusCode;
};

describe('socket activation', () => {
  it('serves on the socket systemd passed, which stays bound across a restart', async () => {
    const server = createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = /** @type {AddressInfo} */ (server.address());
    const fd = /** @type {any} */ (server)._handle.fd;
    const systemd = spawn('sh', ['-c', SYSTEMD, process.execPath, FIXTURE], {
      env: { ...process.env, LISTEN_FDS: '1' },
      stdio: ['pipe', 'pipe', 'inherit', fd],
    });
    const exited = once(systemd, 'exit');
    // The shell has its own copy now; this one must not accept.
    server.close();
    const lines = createInterface({ input: systemd.stdout })[
      Symbol.asyncIterator
    ]();
    const next = async () => {
      const { value } = await lines.next();
      return JSON.parse(String(value));
    };

    const report = await next();
    assert.equal(report.url, `http://127.0.0.1:${port}`);
    assert.deepEqual(report.env, [], 'the variables reach no child');
    if (process.platform === 'linux') {
      assert.doesNotMatch(report.childFd3, /^socket:/, 'nor the socket');
    }
    const status = await healthz(port);
    assert.equal(status, 200);

    systemd.stdin.write('stop\n');
    const stopped = await next();
    assert.deepEqual(stopped, { stopped: report.pid });
    // No daemon runs now: the request waits in the socket's queue for the
    // next one instead of being refused.
    const during = healthz(port);
    const restarted = await next();
    assert.notEqual(restarted.pid, report.pid);
    assert.equal(restarted.url, `http://127.0.0.1:${port}`);
    const queued = await during;
    assert.equal(queued, 200);

    systemd.stdin.end('stop\n');
    await next();
    await exited;
  });

  it('binds by itself without LISTEN_FDS, ignoring a list meant for another process', async () => {
    const child = spawn(process.execPath, [FIXTURE], {
      env: { ...process.env, LISTEN_PID: '1', LISTEN_FDS: '1' },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const exited = once(child, 'exit');
    const lines = createInterface({ input: child.stdout });
    const [line] = await once(lines, 'line');
    const report = JSON.parse(line);
    assert.match(report.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.deepEqual(report.env, []);
    const status = await healthz(Number(new URL(report.url).port));
    assert.equal(status, 200);
    child.stdin.end('stop\n');
    await exited;
  });
});
