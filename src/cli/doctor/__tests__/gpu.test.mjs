import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { describe, it } from 'node:test';

import { socketPath } from '#test/socket.mjs';

import { tempDir } from '../../__tests__/fixtures/cli.mjs';
import { gpuCheck } from '../gpu.mjs';

/** @import { GpuProbe } from '#executor/types.d.ts' */

/**
 * A bootstrap config with only what the check reads.
 * @param {string[]} labels
 * @param {string | null} [agentUser]
 * @param {string} [agentSocket]
 * @returns {any}
 */
const config = (labels, agentUser = null, agentSocket = '/nonexistent') =>
  /** @type {any} */ ({
    cluster: { labels },
    executor: { agentUser, agentSocket },
  });

/**
 * A probe that answers `result`.
 * @param {GpuProbe} result
 * @returns
 * {() => Promise<{ vendor: "nvidia" | "amd" | null; code: number | null; errorCode: string | null; output: string; }>}
 */
const probe = result => async () => result;

const T4 = { vendor: 'nvidia', code: 0, errorCode: null, output: 'GPU 0: T4' };

describe('doctor: GPU containers', () => {
  it('skips macOS, other platforms and nodes without the gpu label', async () => {
    const mac = await gpuCheck({ config: null, env: {}, platform: 'darwin' });
    assert.equal(mac.status, 'skip');
    assert.match(mac.detail, /no GPU/);
    const win = await gpuCheck({ config: null, env: {}, platform: 'win32' });
    assert.equal(win.status, 'skip');
    const unlabelled = await gpuCheck({
      config: config([]),
      env: {},
      platform: 'linux',
      exists: async path => path === '/dev/nvidiactl',
      probe: () => assert.fail('no container without the gpu label'),
    });
    assert.equal(unlabelled.status, 'skip');
    assert.match(unlabelled.detail, /a nvidia GPU driver is loaded.*gpu label/);
    const none = await gpuCheck({
      config: config([]),
      env: {},
      platform: 'linux',
      exists: async () => false,
    });
    assert.equal(none.detail, 'no GPU driver loaded');
  });

  it('passes when the container sees the GPU', async () => {
    const check = await gpuCheck({
      config: config(['gpu']),
      env: {},
      platform: 'linux',
      probe: probe(/** @type {GpuProbe} */ (T4)),
    });
    assert.equal(check.status, 'ok');
    assert.equal(
      check.detail,
      'docker run with --gpus all works as this user: GPU 0: T4'
    );
  });

  it('fails a labelled node without a driver, docker or GPU access', async () => {
    const node = {
      config: config(['gpu']),
      env: {},
      platform: /** @type {const} */ ('linux'),
    };
    const noDriver = await gpuCheck({
      ...node,
      probe: probe({ vendor: null, code: null, errorCode: null, output: '' }),
    });
    assert.equal(noDriver.status, 'fail');
    assert.match(noDriver.detail, /no NVIDIA or AMD driver/);
    const noDocker = await gpuCheck({
      ...node,
      probe: probe({
        vendor: 'amd',
        code: null,
        errorCode: 'ENOENT',
        output: '',
      }),
    });
    assert.equal(noDocker.status, 'fail');
    assert.match(
      noDocker.detail,
      /the ROCm devices fails as this user: docker not found/
    );
    const denied = await gpuCheck({
      ...node,
      probe: probe({
        vendor: 'nvidia',
        code: 125,
        errorCode: null,
        output: 'could not select device driver',
      }),
    });
    assert.match(
      denied.detail,
      /could not select device driver; see vespiary install gpu/
    );
    assert.equal(denied.data?.code, 125);
  });

  it('asks the agent launcher when jobs run as the agent user', async t => {
    const temp = await tempDir();
    t.after(temp.cleanup);
    const socket = socketPath(temp.dir, 'launch.sock');
    const server = createServer(connection => {
      connection.once('data', () =>
        connection.end(
          `${JSON.stringify({ pid: 1, startTime: null, uid: 1002, gpu: T4 })}\n`
        )
      );
    });
    server.listen(socket);
    await once(server, 'listening');
    t.after(() => server.close());
    const check = await gpuCheck({
      config: config(['gpu'], 'vespiary-agent', socket),
      env: {},
      platform: 'linux',
    });
    assert.equal(check.status, 'ok');
    assert.match(check.detail, /as the agent user \(vespiary-agent\)/);
    const gone = await gpuCheck({
      config: config(
        ['gpu'],
        'vespiary-agent',
        socketPath(temp.dir, 'gone.sock')
      ),
      env: {},
      platform: 'linux',
    });
    assert.equal(gone.status, 'fail');
    assert.match(
      gone.detail,
      /could not run a GPU container as the agent user/
    );
  });
});
