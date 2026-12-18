import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { collectHostStats, diskFor } from '../host.mjs';
import { HOST } from './fixtures/host.mjs';

describe('host stats', () => {
  it('keeps going when a probe fails and drops pseudo filesystems', async () => {
    const stats = await collectHostStats({
      currentLoad: async () => /** @type {any} */ ({ currentLoad: 33.333 }),
      mem: async () =>
        /** @type {any} */ ({
          total: 100,
          available: 60,
          swaptotal: 0,
          swapused: 0,
        }),
      fsSize: async () =>
        /** @type {any} */ ([
          {
            mount: '/',
            fs: '/dev/x',
            type: 'ext4',
            size: 10,
            used: 5,
            use: 50,
          },
          {
            mount: '/run',
            fs: 'tmpfs',
            type: 'tmpfs',
            size: 10,
            used: 1,
            use: 10,
          },
        ]),
      cpuTemperature: async () => {
        throw new Error('no sensors');
      },
      networkStats: async () =>
        /** @type {any} */ ([{ iface: 'lo', rx_sec: 5, tx_sec: 5 }]),
      graphics: async () => {
        throw new Error('no lspci');
      },
    });
    assert.equal(stats.cpu.pct, 33.33);
    assert.equal(stats.memory.used, 40);
    assert.deepEqual(
      stats.disks.map(disk => disk.mount),
      ['/']
    );
    assert.deepEqual(stats.temperature, { main: null, max: null });
    assert.deepEqual(stats.network, []);
    assert.deepEqual(stats.gpus, []);
  });

  it('reports GPUs with memory of their own, probing them once in a while', async () => {
    let probes = 0;
    const info = {
      currentLoad: async () => /** @type {any} */ ({ currentLoad: 1 }),
      mem: async () => /** @type {any} */ (null),
      fsSize: async () => [],
      cpuTemperature: async () => /** @type {any} */ ({}),
      networkStats: async () => [],
      graphics: async () => {
        probes += 1;

        return /** @type {any} */ ({
          controllers: [
            { vendor: 'NVIDIA', model: 'RTX 4080', vram: 16_384 },
            { vendor: 'Intel', model: 'UHD 770', vram: 256 },
            { vendor: 'Apple', model: 'M3', vram: 8192, vramDynamic: true },
            {
              vendor: 'Advanced Micro Devices, Inc. [AMD/ATI]',
              model: 'Navi 32 [Radeon RX 7800 XT]',
              busAddress: '03:00.0',
              vram: 256,
            },
          ],
        });
      },
      amdVram: async () => new Map([['0000:03:00.0', 16 * 2 ** 30]]),
    };
    let now = 0;
    const clock = { now: () => now };
    const first = await collectHostStats(info, clock);

    now = 1000;
    await collectHostStats(info, clock);

    assert.deepEqual(first.gpus, [
      { model: 'RTX 4080', vramBytes: 16 * 2 ** 30 },
      { model: 'Navi 32 [Radeon RX 7800 XT]', vramBytes: 16 * 2 ** 30 },
    ]);
    assert.equal(probes, 1);

    now = 2 * 60 * 60_000;
    await collectHostStats(info, clock);

    assert.equal(probes, 2);
  });

  it('finds the filesystem a path lives on', () => {
    assert.equal(diskFor(HOST.disks, '/home/me/.vespiary')?.mount, '/home');
    assert.equal(diskFor(HOST.disks, '/var/lib/vespiary')?.mount, '/');
    assert.equal(diskFor(HOST.disks, '/homework')?.mount, '/');
  });
});
