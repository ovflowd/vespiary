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
    });
    assert.equal(stats.cpu.pct, 33.33);
    assert.equal(stats.memory.used, 40);
    assert.deepEqual(
      stats.disks.map(disk => disk.mount),
      ['/']
    );
    assert.deepEqual(stats.temperature, { main: null, max: null });
    assert.deepEqual(stats.network, []);
  });

  it('finds the filesystem a path lives on', () => {
    assert.equal(diskFor(HOST.disks, '/home/me/.vespiary')?.mount, '/home');
    assert.equal(diskFor(HOST.disks, '/var/lib/vespiary')?.mount, '/');
    assert.equal(diskFor(HOST.disks, '/homework')?.mount, '/');
  });
});
