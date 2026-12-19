import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { limitsSchema } from '#config/sections/system.mjs';

import {
  budgetWarning,
  hostMemory,
  jobReservation,
  memorySlots,
} from '../limits.mjs';

const gib = 2 ** 30;

/**
 * @param {import('node:test').TestContext} t - Test context
 * @param {string} [groups] - Process membership
 */
const hierarchy = async (t, groups = '0::/parent/job') => {
  const root = await mkdtemp(join(tmpdir(), 'memory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const membership = join(root, 'cgroup');
  await writeFile(membership, groups);
  return {
    /** @param {string} name - Relative path
     * @param {Record<string,number|string>} files - Controller values
     */
    async level(name, files) {
      const dir = join(root, name);
      await mkdir(dir, { recursive: true });
      for (const [file, value] of Object.entries(files)) {
        await writeFile(join(dir, `memory.${file}`), String(value));
      }
    },
    /** @param {number} total - Physical bytes
     * @param {number} [available] - Available bytes
     */
    read: (total, available = total) =>
      hostMemory(async () => ({ total, available }), root, membership),
  };
};

describe('cgroup memory admission', () => {
  for (const { kind, stat, legacy } of [
    { kind: 'cache-heavy', stat: `anon 0\nfile ${5 * gib}\n` },
    { kind: 'anonymous-heavy', stat: `anon ${5 * gib}\nfile 0\n` },
    { kind: 'v1 RSS', stat: `total_rss ${5 * gib}\n`, legacy: true },
    { kind: 'unreadable' },
  ]) {
    it(`reserves the full budget with ${kind} stats`, async t => {
      const tree = await hierarchy(
        t,
        legacy ? '3:memory:/parent/job' : '0::/parent/job'
      );
      const dir = legacy ? 'memory/parent/job' : 'parent/job';
      await tree.level(
        dir,
        legacy
          ? { limit_in_bytes: 16 * gib, usage_in_bytes: 5 * gib }
          : { max: 16 * gib, current: 5 * gib }
      );
      if (stat) {
        await tree.level(dir, { stat });
      }
      const memory = await tree.read(16 * gib);
      const budget = 6 * gib;
      const reserved = jobReservation(
        budget,
        [{ limits: { memoryMax: budget } }],
        0
      );
      assert.equal(memory.available, 11 * gib);
      assert.equal(reserved, budget);
      assert.equal(memorySlots(memory, budget, reserved), 0);
    });
  }

  it('keeps the full reservation when processes share pages and counters are unavailable', () => {
    const memory = { total: 10 * gib, available: 7 * gib };
    const budget = 4 * gib;
    const shared = 2 * gib;
    const summedRss = shared * 2;
    assert.equal(memorySlots(memory, budget, budget - summedRss), 1);
    const reserved = jobReservation(budget, [{}], 0);
    assert.equal(reserved, budget);
    assert.equal(memorySlots(memory, budget, reserved), 0);
  });

  it('admits an oversized job only when idle even with all memory available', () => {
    const memory = { total: 6 * gib, available: 6 * gib };
    const budget = 6 * gib;
    assert.equal(memorySlots(memory, budget, 0, true), 1);
    assert.equal(memorySlots(memory, budget, 0, false), 0);
  });

  it('warns when the installed reservation exceeds usable memory', () => {
    const limits = limitsSchema.parse({ memoryMax: '2G' });
    assert.equal(budgetWarning(4 * gib, limits), null);
    assert.ok(budgetWarning(4 * gib, limits, 6 * gib));
  });

  for (const [host, leaf] of [
    [64, 16],
    [32, 0],
  ]) {
    it(`bounds a ${leaf || 'max'} GiB leaf by its 4 GiB parent`, async t => {
      const tree = await hierarchy(t);
      await tree.level('parent/job', {
        max: leaf * gib || 'max',
        high: 'max',
        current: 0,
      });
      await tree.level('parent', { max: 4 * gib, current: gib });
      const memory = await tree.read(host * gib);
      assert.deepEqual(memory, { total: 4 * gib, available: 3 * gib });
      assert.equal(memorySlots(memory, 6 * gib, 0, true), 1);
      assert.equal(memorySlots(memory, 6 * gib, 6 * gib), 0);
      assert.ok(
        budgetWarning(memory.total, limitsSchema.parse({ memoryMax: '6G' }))
      );
    });
  }

  it('uses sibling usage across an unreadable level and respects host availability', async t => {
    const tree = await hierarchy(t);
    await tree.level('parent/job', {
      high: 8 * gib,
      max: 16 * gib,
      current: gib,
    });
    await tree.level('parent/memory.max', {});
    await tree.level('', { max: 12 * gib, current: 10 * gib });
    const memory = await tree.read(32 * gib);
    assert.deepEqual(memory, {
      total: 8 * gib,
      available: 2 * gib,
    });
    const low = await tree.read(32 * gib, gib);
    assert.equal(low.available, gib);
    await tree.level('', { high: 9 * gib });
    const over = await tree.read(32 * gib);
    assert.equal(over.available, 0);
  });

  it('uses ancestor usage, or counts all host usage against the ceiling, when current is unreadable', async t => {
    const tree = await hierarchy(t);
    await tree.level('parent/job', { max: 8 * gib });
    const idle = await tree.read(64 * gib, 64 * gib);
    assert.deepEqual(idle, { total: 8 * gib, available: 8 * gib });
    const busy = await tree.read(64 * gib, 61 * gib);
    assert.equal(busy.available, 5 * gib);
    const full = await tree.read(64 * gib, 10 * gib);
    assert.equal(full.available, 0);
    await tree.level('parent/job', { max: 8 * gib, current: 'garbage' });
    const malformed = await tree.read(64 * gib, 64 * gib);
    assert.equal(malformed.available, 8 * gib);
    await tree.level('parent', { max: 'max', current: 3 * gib });
    const parent = await tree.read(64 * gib);
    assert.equal(parent.available, 5 * gib);
  });

  it('honours a v1 parent soft limit with unlimited hard limits', async t => {
    const tree = await hierarchy(t, '3:memory:/parent/job');
    const unlimited = '9223372036854771712';
    await tree.level('memory/parent/job', {
      limit_in_bytes: unlimited,
      soft_limit_in_bytes: unlimited,
      usage_in_bytes: 0,
    });
    await tree.level('memory/parent', {
      limit_in_bytes: unlimited,
      soft_limit_in_bytes: 4 * gib,
      usage_in_bytes: gib,
    });
    const memory = await tree.read(64 * gib);
    assert.deepEqual(memory, { total: 4 * gib, available: 3 * gib });
    assert.equal(memorySlots(memory, 6 * gib, 0, true), 1);
    assert.equal(memorySlots(memory, 6 * gib, 6 * gib), 0);
  });

  it('follows the v1 memory controller on hybrid hosts', async t => {
    const tree = await hierarchy(t, '0::/other\n3:cpu,memory:/parent/job\n');
    await tree.level('memory/parent/job', {
      limit_in_bytes: '9223372036854771712',
      usage_in_bytes: 0,
    });
    await tree.level('memory/parent', {
      limit_in_bytes: 4 * gib,
      usage_in_bytes: gib,
    });
    const memory = await tree.read(64 * gib);
    assert.deepEqual(memory, {
      total: 4 * gib,
      available: 3 * gib,
    });
  });
});
