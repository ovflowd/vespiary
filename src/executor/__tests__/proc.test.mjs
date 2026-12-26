import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir, uptime } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  isProcessAlive,
  nodeStartedAt,
  parseProcStat,
  processStartTime,
  verifiedProcess,
} from '#core/proc.mjs';
import { groupAlive, processTree } from '#core/process-tree.mjs';
import { requiresProc } from '#test/host.mjs';

/**
 * @param {number} pid
 * @param {number} ppid
 * @returns {{ pid: number; ppid: number; state: string; pgrp: number; utime: number; stime: number; startTime: number; rssPages: number; }}
 */
const proc = (pid, ppid) => ({
  pid,
  ppid,
  state: 'S',
  pgrp: pid,
  utime: 0,
  stime: 0,
  startTime: 0,
  rssPages: 0,
});

describe('parseProcStat', () => {
  it('counts fields after the last parenthesis, whatever the command name holds', () => {
    const fields = ['S', '1', '4242', '4242'];
    while (fields.length < 19) {
      fields.push('0');
    }
    fields[11] = '150';
    fields[12] = '50';
    fields[13] = '7';
    fields[14] = '3';
    fields.push('1234567', '0', '321');
    const stat = parseProcStat(`4243 (weird ) (name) ${fields.join(' ')}`);
    assert.deepEqual(stat, {
      pid: 4243,
      state: 'S',
      ppid: 1,
      pgrp: 4242,
      utime: 150,
      stime: 50,
      waitedTime: 10,
      startTime: 1234567,
      threads: 0,
      rssPages: 321,
    });
  });

  it('rejects a line without a command name or with too few fields', () => {
    assert.equal(parseProcStat('4243 S 1 4242'), null);
    assert.equal(parseProcStat('4243 (short) S 1 4242'), null);
  });
});

describe('processTree', () => {
  it('walks a process tree from its roots', () => {
    const tree = processTree(
      [proc(1, 0), proc(10, 1), proc(11, 10), proc(12, 11), proc(20, 1)],
      [10]
    );
    assert.deepEqual(tree.map(entry => entry.pid).toSorted(), [10, 11, 12]);
  });

  it('ignores roots that are not running', () => {
    assert.deepEqual(processTree([proc(1, 0)], [99]), []);
  });
});

describe('groupAlive', () => {
  it('ignores zombies, and asks kill(2) about a group that proc hides', async t => {
    const skip = await requiresProc();
    if (skip) {
      t.skip(skip);
      return;
    }
    const child = spawn(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 30_000)'],
      {
        detached: true,
        stdio: 'ignore',
      }
    );
    t.after(() => child.kill('SIGKILL'));
    const pid = Number(child.pid);
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vespiary-proc-'));
    /**
     * Lists one process in the fake proc.
     *
     * @param {number} member
     * @param {string} state
     * @param {number} pgrp
     */
    const list = async (member, state, pgrp) => {
      await mkdir(join(dir.path, String(member)), { recursive: true });
      const rest = Array.from({ length: 19 }, () => 0).join(' ');
      await writeFile(
        join(dir.path, String(member), 'stat'),
        `${member} (command) ${state} 1 ${pgrp} ${rest}`
      );
    };

    // As with hidepid, only someone else's process shows.
    await list(1, 'S', 1);
    const hidden = await groupAlive(pid, dir.path);
    assert.equal(hidden, true, 'hidden, but it runs');

    await list(2, 'Z', pid);
    const zombies = await groupAlive(pid, dir.path);
    assert.equal(zombies, false, 'only a zombie');

    await list(3, 'S', pid);
    const running = await groupAlive(pid, dir.path);
    assert.equal(running, true, 'one still runs');

    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
    await list(2, 'Z', 1);
    await list(3, 'S', 1);
    const gone = await groupAlive(pid, dir.path);
    assert.equal(gone, false, 'the group is gone');
  });
});

it('knows when the node started', async () => {
  const startedAt = await nodeStartedAt(0);
  const age = -startedAt;
  assert.ok(age >= process.uptime() * 1000);
  assert.ok(age <= (uptime() + 1) * 1000);
});

describe('isProcessAlive', () => {
  it('never authorizes a signal based on existence alone', async () => {
    const exists = await isProcessAlive(process.pid, null);
    assert.ok(exists);
    const start = await processStartTime(process.pid);
    const verified = await verifiedProcess(process.pid, start);
    assert.equal(verified, start !== null);
    for (const unknown of [null, undefined, (start ?? 0) + 1]) {
      const match = await verifiedProcess(process.pid, unknown);
      assert.equal(match, false);
    }
  });

  it('tells a live process from a recycled pid', async () => {
    const skip = await requiresProc();
    const start = await processStartTime(process.pid);
    if (skip) {
      assert.equal(start, null);
      const unverified = await isProcessAlive(process.pid, 1);
      assert.equal(unverified, false);
      const exists = await isProcessAlive(process.pid, null);
      assert.equal(exists, true);
      return;
    }
    assert.ok(start !== null);
    const self = await isProcessAlive(process.pid, start);
    assert.equal(self, true);
    const reused = await isProcessAlive(process.pid, (start ?? 0) + 1);
    assert.equal(reused, false);
    const none = await isProcessAlive(0, null);
    assert.equal(none, false);
  });
});
