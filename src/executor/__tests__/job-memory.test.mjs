import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { readJobMemory, swapRoom } from '../job-memory.mjs';

/** @import {TestContext} from 'node:test' */
/**
 * A slice with one job, and the host's swap counters.
 * @param {TestContext} t
 * @param {{swapFree:number,job?:Record<string,string>,slice?:Record<string,string>}} files
 * @returns {Promise<readonly [string, string, string]>}
 */
const cgroup = async (t, { swapFree, job = {}, slice = {} }) => {
  const root = await mkdtemp(join(tmpdir(), 'vespiary-swap-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'slice', 'job');
  await mkdir(dir, { recursive: true });
  for (const [parent, values] of /** @type {const} */ ([
    [dir, job],
    [join(root, 'slice'), slice],
  ])) {
    for (const [name, value] of Object.entries(values)) {
      await writeFile(join(parent, name), `${value}\n`);
    }
  }
  const meminfo = join(root, 'meminfo');
  await writeFile(meminfo, `MemFree: 1 kB\nSwapFree:       ${swapFree} kB\n`);
  return /** @type {const} */ ([dir, root, meminfo]);
};
const unlimited = { 'memory.swap.max': 'max', 'memory.swap.current': '0' };

it('counts swap only within host, job and slice limits', async t => {
  for (const [files, expected] of /** @type {const} */ ([
    [{ swapFree: 0, job: unlimited, slice: unlimited }, 0],
    [{ swapFree: 8, job: unlimited, slice: unlimited }, 8192],
    [{ swapFree: 8, job: { 'memory.swap.max': '0' }, slice: unlimited }, 0],
    [
      {
        swapFree: 8,
        job: unlimited,
        slice: { 'memory.swap.max': '5000', 'memory.swap.current': '1000' },
      },
      4000,
    ],
    [{ swapFree: 8 }, 0],
  ])) {
    const paths = await cgroup(t, files);
    const room = await swapRoom(...paths);
    assert.equal(room, expected, JSON.stringify(files));
  }
});

it('separates what a job can give back from what it cannot', async t => {
  const job = {
    ...unlimited,
    'memory.high': '9000',
    'memory.pressure':
      'some avg10=12.50 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1',
    'memory.stat':
      'anon 6000\nfile 3000\nshmem 1000\nkernel_stack 10\nslab_unreclaimable 20\nactive_file 500\ninactive_file 1500',
  };
  const without = await cgroup(t, { swapFree: 0, job, slice: unlimited });
  const pinned = await readJobMemory(...without);
  assert.deepEqual(pinned, {
    softLimit: 9000,
    psi: 12.5,
    cache: 2000,
    unreclaimable: 7030,
  });
  const swapping = await cgroup(t, { swapFree: 4, job, slice: unlimited });
  const { unreclaimable } = await readJobMemory(...swapping);
  assert.equal(unreclaimable, 7030 - 4096);
  const unreadable = await cgroup(t, { swapFree: 0 });
  const unknown = await readJobMemory(...unreadable);
  assert.deepEqual(unknown, {
    softLimit: null,
    psi: null,
    cache: 0,
    unreclaimable: null,
  });
});
