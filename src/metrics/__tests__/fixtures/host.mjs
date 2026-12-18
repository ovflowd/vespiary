/** @import { HostStats } from '../../types.d.ts' */

/** @type {HostStats} */
export const HOST = {
  at: 1,
  cpu: { pct: 12.5, cores: 8 },
  load: [0.5, 0.25, 0.125],
  memory: {
    total: 16e9,
    used: 4e9,
    available: 12e9,
    swapTotal: 0,
    swapUsed: 0,
  },
  disks: [
    { mount: '/', fs: '/dev/sda1', size: 100e9, used: 40e9, pct: 40 },
    { mount: '/home', fs: '/dev/sda2', size: 200e9, used: 50e9, pct: 25 },
  ],
  temperature: { main: 48, max: 61 },
  network: [{ iface: 'eth0', rxPerSec: 1000, txPerSec: 200 }],
  uptimeSec: 100,
  arch: 'x64',
  gpus: [{ model: 'RTX 4080', vramBytes: 16 * 2 ** 30 }],
};
