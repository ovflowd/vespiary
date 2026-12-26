import assert from 'node:assert/strict';
import { uptime } from 'node:os';
import { describe, it } from 'node:test';

import {
  isProcessAlive,
  nodeStartedAt,
  parseProcStat,
  processStartTime,
  verifiedProcess,
} from '#core/proc.mjs';
import { processTree } from '#core/process-tree.mjs';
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
