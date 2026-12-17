import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  amdDeviceGids,
  dockerGpuArgs,
  gpuEnv,
  gpuGrant,
  gpuVendor,
  probeGpu,
  wantsGpu,
} from '../gpu.mjs';
import { requestAgent } from '../isolation.mjs';

const LAUNCHER_ENTRY = new URL(
  './fixtures/agent-launcher-entry.mjs',
  import.meta.url
).pathname;

/**
 * A path check that finds only `present`.
 * @param {string[]} present
 */
const only = present => async (/** @type {string} */ path) =>
  present.includes(path);

/**
 * A directory holding a fake `docker` that logs its arguments and runs `body`.
 * @param {string} dir
 * @param {string} body
 */
async function fakeDocker(dir, body) {
  await mkdir(dir, { recursive: true });
  const bin = join(dir, 'docker');
  await writeFile(
    bin,
    `#!/bin/sh\necho "$@" > "${join(dir, 'args')}"\n${body}\n`
  );
  await chmod(bin, 0o755);
  return dir;
}

describe('GPU', () => {
  /** @type {string} */
  let dir;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'vsp-gpu-'));
  });
  after(() => rm(dir, { recursive: true, force: true }));

  it('finds the vendor by its device nodes, NVIDIA first', async () => {
    const both = await gpuVendor(only(['/dev/nvidiactl', '/dev/kfd']));
    assert.equal(both, 'nvidia');
    const amd = await gpuVendor(only(['/dev/kfd']));
    assert.equal(amd, 'amd');
    const none = await gpuVendor(only([]));
    assert.equal(none, null);
  });

  it('tells a GPU job what to pass docker run', () => {
    assert.ok(wantsGpu({ labels: ['big', 'gpu'] }));
    assert.ok(!wantsGpu({ labels: ['big'] }));
    assert.deepEqual(
      gpuEnv({ vendor: 'nvidia', dockerArgs: dockerGpuArgs('nvidia') }),
      { VESPIARY_GPU: 'nvidia', VESPIARY_DOCKER_GPU_ARGS: '--gpus all' }
    );
    assert.deepEqual(
      gpuEnv({ vendor: 'amd', dockerArgs: dockerGpuArgs('amd', [44, 989]) }),
      {
        VESPIARY_GPU: 'amd',
        VESPIARY_DOCKER_GPU_ARGS:
          '--device /dev/kfd --device /dev/dri --group-add 44 --group-add 989',
      }
    );
    assert.deepEqual(gpuEnv(undefined), {});
    assert.deepEqual(gpuEnv(null), {
      VESPIARY_GPU: 'none',
      VESPIARY_DOCKER_GPU_ARGS: '',
    });
  });

  it('adds the groups that own the AMD devices by gid, render included', async () => {
    const owners = /** @type {Record<string, number>} */ ({
      '/dev/kfd': 989,
      '/dev/dri/renderD128': 989,
      '/dev/dri/renderD129': 989,
      '/dev/dri/card0': 44,
    });
    const deps = {
      gidOf: async (/** @type {string} */ path) => owners[path] ?? null,
      list: async () => ['card0', 'renderD128', 'renderD129', 'by-path'],
    };
    const gids = await amdDeviceGids(deps);
    assert.deepEqual(gids, [989], 'render nodes, not card0 alone');
    const grant = await gpuGrant({ ...deps, exists: only(['/dev/kfd']) });
    assert.deepEqual(grant, {
      vendor: 'amd',
      dockerArgs: [
        '--device',
        '/dev/kfd',
        '--device',
        '/dev/dri',
        '--group-add',
        '989',
      ],
    });
    const rootOwned = await amdDeviceGids({
      gidOf: async () => 0,
      list: async () => ['renderD128'],
    });
    assert.deepEqual(rootOwned, []);
    assert.deepEqual(dockerGpuArgs('amd').slice(-2), ['--group-add', 'video']);
  });

  it('runs nvidia-smi in a container with --gpus all', async () => {
    const bin = await fakeDocker(join(dir, 'ok'), 'echo "GPU 0: Tesla T4"');
    const probe = await probeGpu(
      { PATH: bin },
      { exists: only(['/dev/nvidiactl']) }
    );
    assert.deepEqual(probe, {
      vendor: 'nvidia',
      code: 0,
      errorCode: null,
      output: 'GPU 0: Tesla T4',
    });
    const args = await readFile(join(bin, 'args'), 'utf8');
    assert.equal(args.trim(), 'run --rm --gpus all ubuntu:24.04 nvidia-smi -L');
  });

  it("reports what docker said when the container can't get the GPU", async () => {
    const bin = await fakeDocker(
      join(dir, 'denied'),
      'echo \'could not select device driver "" with capabilities: [[gpu]]\' >&2; exit 125'
    );
    const probe = await probeGpu(
      { PATH: bin },
      {
        exists: only(['/dev/kfd']),
        gidOf: async () => 989,
        list: async () => ['renderD128'],
      }
    );
    assert.equal(probe.vendor, 'amd');
    assert.equal(probe.code, 125);
    assert.match(probe.output, /could not select device driver/);
    const args = await readFile(join(bin, 'args'), 'utf8');
    assert.match(
      args,
      /--device \/dev\/kfd --device \/dev\/dri --group-add 989 ubuntu:24\.04 sh -c /
    );
    assert.match(
      args,
      /test -r "\$d" -a -w "\$d"/,
      'the AMD probe opens the devices, not only lists them'
    );
  });

  it('runs nothing without a GPU', async () => {
    const probe = await probeGpu(
      { PATH: join(dir, 'none') },
      { exists: only([]) }
    );
    assert.deepEqual(probe, {
      vendor: null,
      code: null,
      errorCode: null,
      output: '',
    });
  });

  it('runs the probe in the agent launcher and replies with how it went', async t => {
    const socket = join(dir, 'launch.sock');
    const server = createServer(connection => {
      const child = spawn(process.execPath, [LAUNCHER_ENTRY, tmpdir()], {
        stdio: [connection, 'ignore', 'inherit'],
        env: { PATH: join(dir, 'none') },
      });
      child.once('spawn', () => connection.destroy());
    });
    server.listen(socket);
    await once(server, 'listening');
    t.after(() => server.close());
    const reply = await requestAgent(
      socket,
      { op: 'gpu' },
      { timeoutMs: 20_000 }
    );
    assert.ok(reply.gpu, 'a GPU probe replies with how it went');
    assert.notEqual(reply.gpu.code, 0, 'no docker on its PATH');
    const probe = await requestAgent(socket, { op: 'probe' });
    assert.equal(probe.gpu, undefined, 'a plain probe runs no container');
  });
});
