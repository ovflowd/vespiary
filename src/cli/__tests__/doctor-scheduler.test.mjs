import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { schedulerCheck } from '../doctor/scheduler.mjs';

/** A made-up sysfs and a `systemctl` that answers for the jobs' slice.
 * @param {{state?:string,ops?:string,cpus?:string}} machine - What it says
 * @returns {Promise<Parameters<typeof schedulerCheck>[0]>} The options */
const machine = async ({ state, ops = '', cpus = '' }) => {
  const dir = await mkdtemp(join(tmpdir(), 'scheduler-'));
  const sysfs = join(dir, 'kernel');
  await mkdir(join(sysfs, 'sched_ext', 'root'), { recursive: true });
  if (state) {
    await writeFile(join(sysfs, 'sched_ext', 'state'), `${state}\n`);
    await writeFile(join(sysfs, 'sched_ext', 'root', 'ops'), `${ops}\n`);
  }
  const systemctl = join(dir, 'systemctl');
  await writeFile(systemctl, `#!/bin/sh\necho '${cpus}'\n`);
  await chmod(systemctl, 0o755);
  return { env: { PATH: dir }, sysfs };
};

describe('the scheduler check', { skip: process.platform === 'win32' }, () => {
  it('says nothing under the scheduler of the kernel', async () => {
    const none = await machine({});
    const noneCheck = await schedulerCheck(none);
    assert.equal(noneCheck, null);
    const off = await machine({ state: 'disabled' });
    const offCheck = await schedulerCheck(off);
    assert.equal(offCheck, null);
  });

  it('warns about one that ignores job priority, and says what to do', async () => {
    const lavd = await machine({
      state: 'enabled',
      ops: 'lavd_1.1.5_x86_64_unknown_linux_gnu',
    });
    const check = await schedulerCheck(lavd);
    assert.equal(check?.status, 'warn');
    assert.match(check?.detail ?? '', /scx_lavd .*AllowedCPUs=/);
  });

  it('only mentions one it knows nothing about', async () => {
    const other = await machine({ state: 'enabled', ops: 'bpfland_1.0' });
    const check = await schedulerCheck(other);
    assert.equal(check?.status, 'info');
  });

  it('is content once jobs have CPUs of their own', async () => {
    const apart = await machine({
      state: 'enabled',
      ops: 'lavd_1.1.5',
      cpus: '2-15',
    });
    const check = await schedulerCheck(apart);
    assert.equal(check?.status, 'ok');
  });
});
