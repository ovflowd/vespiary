/** @import { Job } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { landPolicy } from '#config/sections/merge-queue.mjs';
import { fingerprint } from '#git/queue/repair-policy.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { MEMORY_PASS_MS } from '../constants.mjs';
/** @import { TestServices } from '../../__tests__/fixtures/types.js' */

const gib = 2 ** 30;
const memory = { free: 2 * gib, ceiling: 4 * gib, auto: true };
const candidate = { deterministic: true, mergeHead: 'a'.repeat(40) };
const roomy = { ...memory, free: 4 * gib };
const check = { checks: [['npm', 'test']] };

for (const driver of DRIVERS) {
  /**
   * Services with a project and shorthands to queue and lease.
   * @returns {Promise<{ t:
   * TestServices, enqueue: (title:
   * string, extra?: object, by?: string) => Promise<Job>, enqueueBig: (title:
   * string, extra?: object, options?: { by?: string, size?: number }) =>
   * Promise<void>, repairInput: () => Promise<{ mode: string, provider: string,
   * metadata: { hunkOnly: boolean, repairPolicy: string, target: string } }>,
   * next: (offer?:
   * object) => Promise<string | undefined> }>}
   */
  const setup = async () => {
    const t = await createTestServices({ driver });
    const project = await createProject(t.services);
    const { queue } = t.services;
    /**
     * @param {string} title - Job
     * @param {object} [extra] - Priority and metadata
     * @param {string} [by] - Who queues it
     * @returns {Promise<Job>}
     */
    const enqueue = (title, extra = {}, by = 'merge-queue') =>
      queue.enqueue(
        { project: project.id, title, prompt: 'p', ...extra },
        { by }
      );
    /**
     * @param {string} title - Job that needs more memory than is free
     * @param {object} [extra] - Priority and metadata
     * @param {{ by?: string, size?: number }} [options] - Who queues it, and its memory
     */
    const enqueueBig = async (
      title,
      extra = { priority: 5 },
      { by = 'test', size = 3 * gib } = {}
    ) => {
      const job = await enqueue(title, extra, by);
      await t.store.run('UPDATE jobs SET memory_retry = ? WHERE id = ?', [
        size,
        job.id,
      ]);
    };
    /**
     * Allows conflict repairs, and returns what the queue sends with one.
     * @returns {Promise<{ mode: string, provider: string, metadata: { hunkOnly:
     * boolean, repairPolicy: string, target: string } }>}
     */
    const repairInput = async () => {
      const { settings } = t.services;
      await settings.update(
        'mergeQueue',
        { enabled: true, conflicts: true },
        { by: 'test' }
      );
      const all = await settings.getAll();
      const policy = landPolicy.parse(all.mergeQueue);
      return {
        mode: 'ro',
        provider: 'codex',
        metadata: {
          hunkOnly: true,
          repairPolicy: fingerprint(policy, all),
          target: 'codex',
        },
      };
    };
    /**
     * @param {object} [offer] - What the node sends
     * @returns {Promise<string | undefined>}
     */
    const next = async offer => {
      const job = await queue.lease({ nodeId: 'n1', ...offer });
      return job?.title;
    };
    return { t, enqueue, enqueueBig, repairInput, next };
  };

  it(`gives out the proof of a check rule after all other work (${driver})`, async () => {
    const { t, enqueue, next } = await setup();
    await using _ = t;
    const proof = {
      mode: 'ro',
      metadata: { ...check, ruleProof: { digest: 'a', probes: 1 } },
    };
    await enqueue('proof', { ...proof, priority: 900 });
    await enqueue('work', { priority: -900 }, 'test');
    await enqueue('check', { mode: 'ro', metadata: check });
    await enqueue('second proof', proof);
    const offer = { ruleProof: true, capacity: 9 };
    const titles = [];
    for (let i = 0; i < 4; i++) {
      const title = await next(offer);
      titles.push(title);
    }
    // One proof at a time.
    assert.deepEqual(titles, ['check', 'work', 'proof', undefined]);
    await enqueue('more', {}, 'test');
    const two = { nodeId: 'n3', ruleProof: true, capacity: 2 };
    const more = await next(two);
    const full = await next(two);
    assert.deepEqual([more, full], ['more', undefined], 'the last free slot');
    const alone = await next({ nodeId: 'n2', ruleProof: true, capacity: 1 });
    assert.equal(alone, 'second proof', 'a node with one slot has no other');
  });

  it(`goes past a job that does not fit, then holds back for it (${driver})`, async () => {
    const { t, enqueue, enqueueBig, next } = await setup();
    await using _ = t;
    await enqueueBig('big');
    for (const title of ['one', 'two', 'three']) {
      await enqueue(title, {}, 'test');
    }
    const first = await next({
      memory,
      memoryBlocked: () => assert.fail('The node got a job'),
    });
    assert.equal(first, 'one');
    t.clock.advance(MEMORY_PASS_MS - 1);
    const second = await next({ memory });
    assert.equal(second, 'two');
    t.clock.advance(1);
    let blocked = 0;
    const held = await next({
      memory,
      /** @param {number} estimate - Memory it waits for */
      memoryBlocked: estimate => {
        blocked = estimate;
      },
    });
    assert.equal(held, undefined, 'its time is over');
    assert.equal(blocked, 3 * gib);
    const elsewhere = await next({ nodeId: 'n2', memory });
    assert.equal(elsewhere, 'three', 'each node counts for itself');
    const big = await next({ memory: { ...memory, free: 4 * gib } });
    assert.equal(big, 'big');
  });

  it(`holds back for a job that needs more CPU cores than are free (${driver})`, async () => {
    const { t, enqueue, next } = await setup();
    await using _ = t;
    const cpu = { free: 2, defaultCores: null, ceiling: 4 };
    await enqueue('big', { priority: 5, cpu: { cores: 8 } }, 'test');
    await enqueue('one', { cpu: { cores: 1 } }, 'test');
    await enqueue('two', {}, 'test');
    await enqueue('three', {}, 'test');
    const first = await next({
      cpu,
      cpuBlocked: () => assert.fail('The node got a job'),
    });
    assert.equal(first, 'one');
    t.clock.advance(MEMORY_PASS_MS - 1);
    const second = await next({ cpu });
    assert.equal(second, 'two');
    t.clock.advance(1);
    let waits = false;
    const held = await next({
      cpu,
      memory,
      memoryBlocked: () => assert.fail('Memory is free'),
      /** Notes the reason. */
      cpuBlocked: () => {
        waits = true;
      },
    });
    assert.equal(held, undefined, 'its time is over');
    assert.ok(waits);
    const big = await next({ cpu: { ...cpu, free: 4 } });
    assert.equal(big, 'big');
  });

  it(`starts jobs without a CPU limit on a node with no cores left (${driver})`, async () => {
    const { t, enqueue, next } = await setup();
    await using _ = t;
    await enqueue('one', {}, 'test');
    const cpu = { free: 0, defaultCores: null, ceiling: 1 };
    const first = await next({ cpu });
    assert.equal(first, 'one');
  });

  it(`does not wait longer when the clock goes back (${driver})`, async () => {
    const { t, enqueue, enqueueBig, next } = await setup();
    await using _ = t;
    await enqueueBig('big');
    for (const title of ['one', 'two', 'three']) {
      await enqueue(title, {}, 'test');
    }
    await next({ memory });
    t.clock.advance(-MEMORY_PASS_MS * 4);
    const second = await next({ memory });
    assert.equal(second, 'two');
    t.clock.advance(MEMORY_PASS_MS);
    const held = await next({ memory });
    assert.equal(held, undefined);
  });

  it(`counts from when a job was first passed over, whatever comes before it (${driver})`, async () => {
    const { t, enqueue, enqueueBig, next } = await setup();
    await using _ = t;
    for (const title of ['one', 'two', 'three']) {
      await enqueue(title, {}, 'test');
    }
    t.clock.advance(MEMORY_PASS_MS * 2);
    await enqueueBig('big');
    const first = await next({ memory });
    assert.equal(first, 'one', 'waiting in the queue is not being passed over');
    t.clock.advance(MEMORY_PASS_MS / 2);
    await enqueueBig('bigger', { priority: 10 });
    const second = await next({ memory });
    assert.equal(second, 'two');
    t.clock.advance(MEMORY_PASS_MS / 2);
    const held = await next({ memory });
    assert.equal(held, undefined, 'the new job does not start its time again');
  });

  it(`holds back for one job at a time (${driver})`, async () => {
    const { t, enqueue, enqueueBig, next } = await setup();
    await using _ = t;
    await enqueueBig('big 1');
    await enqueueBig('big 2');
    for (const title of ['one', 'two', 'three', 'four']) {
      await enqueue(title, {}, 'test');
    }
    const first = await next({ memory });
    assert.equal(first, 'one');
    t.clock.advance(MEMORY_PASS_MS);
    const held = await next({ memory });
    assert.equal(held, undefined);
    const big = await next({ memory: roomy });
    assert.equal(big, 'big 1');
    const second = await next({ memory });
    assert.equal(second, 'two', 'the next one lets others pass again');
    t.clock.advance(MEMORY_PASS_MS - 1);
    const third = await next({ memory });
    assert.equal(third, 'three');
    t.clock.advance(1);
    const again = await next({ memory });
    assert.equal(again, undefined);
    const last = await next({ memory: roomy });
    assert.equal(last, 'big 2');
  });

  it(`keeps the time of a job when one behind it finds room (${driver})`, async () => {
    const { t, enqueue, enqueueBig, next } = await setup();
    await using _ = t;
    const size = 2.5 * gib;
    await enqueueBig('big');
    await enqueueBig('medium', { priority: 4 }, { size });
    await enqueue('one', {}, 'test');
    await enqueue('two', {}, 'test');
    const first = await next({ memory });
    assert.equal(first, 'one');
    t.clock.advance(MEMORY_PASS_MS / 2);
    const medium = await next({ memory: { ...memory, free: size } });
    assert.equal(medium, 'medium');
    t.clock.advance(MEMORY_PASS_MS / 2);
    const held = await next({ memory });
    assert.equal(held, undefined);
  });

  it(`does not let large checks restart the time of other work (${driver})`, async () => {
    const { t, enqueue, enqueueBig, next } = await setup();
    await using _ = t;
    const queued = { by: 'merge-queue' };
    await enqueueBig('check 1', { metadata: check }, queued);
    await enqueueBig('check 2', { metadata: check }, queued);
    await enqueueBig('work');
    await enqueue('one', {}, 'test');
    await enqueue('two', {}, 'test');
    const first = await next({ memory });
    assert.equal(first, 'one');
    t.clock.advance(MEMORY_PASS_MS);
    const big = await next({ memory: roomy });
    assert.equal(big, 'check 1');
    const held = await next({ memory });
    assert.equal(held, undefined, 'the work has waited its time');
    const work = await next({ memory: roomy });
    assert.equal(work, 'work');
    const second = await next({ memory });
    assert.equal(second, 'two');
  });

  it(`never passes a merge or conflict repair that does not fit (${driver})`, async () => {
    const { t, enqueue, enqueueBig, repairInput, next } = await setup();
    await using _ = t;
    const repair = await repairInput();
    await enqueue('small', { priority: 211 }, 'test');
    await enqueue('small check', { metadata: check });
    for (const extra of [{ metadata: candidate }, repair]) {
      await enqueueBig('first', extra, { by: 'merge-queue' });
      let blocked = 0;
      const held = await next({
        memory,
        /** @param {number} estimate - Memory it waits for */
        memoryBlocked: estimate => {
          blocked = estimate;
        },
      });
      assert.equal(held, undefined);
      assert.equal(blocked, 3 * gib);
      const first = await next({ memory: roomy });
      assert.equal(first, 'first');
    }
  });

  it(`forgets a job that left the queue (${driver})`, async () => {
    const { t, enqueue, enqueueBig, next } = await setup();
    await using _ = t;
    const { queue } = t.services;
    await enqueueBig('big');
    await enqueue('one', {}, 'test');
    await next({ memory });
    const taken = await queue.lease({ nodeId: 'n2' });
    assert.equal(taken?.title, 'big');
    await next({ memory });
    await queue.fail(String(taken?.id), String(taken?.leaseToken), {
      error: 'lost',
      retryable: true,
    });
    t.clock.advance(MEMORY_PASS_MS * 2);
    await enqueue('two', {}, 'test');
    const passed = await next({ memory });
    assert.equal(passed, 'two');
  });

  it(`stops after a page of jobs that do not fit (${driver})`, async () => {
    const { t, enqueue, enqueueBig, next } = await setup();
    await using _ = t;
    for (let index = 0; index < 50; index += 1) {
      await enqueueBig(`big ${index}`);
    }
    await enqueue('one', {}, 'test');
    const none = await next({ memory });
    assert.equal(none, undefined);
  });

  it(`leases merges and conflict repairs first, then checks (${driver})`, async () => {
    const { t, enqueue, repairInput, next } = await setup();
    await using _ = t;
    const repair = await repairInput();
    await enqueue('work', { priority: 211 }, 'test');
    await enqueue('agent work of the queue', {
      priority: 212,
      metadata: { mergeHead: candidate.mergeHead, repairFrom: 'b'.repeat(40) },
    });
    await enqueue('check', { metadata: check });
    await enqueue('repair', repair);
    await enqueue('regenerate', {
      metadata: { ...candidate, ...check, generateFrom: 'main' },
    });
    await enqueue('merge', { metadata: candidate });
    /** @type {(string|undefined)[]} */
    const order = [];
    for (let index = 0; index < 6; index += 1) {
      const title = await next();
      order.push(title);
    }
    const parked = await t.services.queue.list({ state: 'parked' });
    assert.deepEqual(
      parked.map(job => job.error),
      []
    );
    assert.deepEqual(order, [
      'repair',
      'regenerate',
      'merge',
      'agent work of the queue',
      'work',
      'check',
    ]);
  });

  it(`gives nobody else a place of the merge queue (${driver})`, async () => {
    const { t, enqueue, next } = await setup();
    await using _ = t;
    for (const metadata of [candidate, { hunkOnly: true }, check]) {
      await enqueue('claims it', { metadata }, 'token:merge-queue');
    }
    await enqueue('work', { priority: 1 }, 'test');
    const first = await next();
    assert.equal(first, 'work');
  });

  it(`gives checks no more than every second turn while work waits (${driver})`, async () => {
    const { t, enqueue, next } = await setup();
    await using _ = t;
    for (const title of ['check 1', 'check 2', 'check 3', 'check 4']) {
      await enqueue(title, { metadata: check });
    }
    await enqueue('work 1', {}, 'test');
    await enqueue('work 2', {}, 'test');
    const first = await next();
    assert.equal(first, 'check 1');
    await enqueue('merge', { metadata: candidate });
    /** @type {(string|undefined)[]} */
    const order = [];
    for (let index = 0; index < 6; index += 1) {
      const title = await next();
      order.push(title);
    }
    assert.deepEqual(order, [
      'merge',
      'work 1',
      'check 2',
      'work 2',
      'check 3',
      'check 4',
    ]);
  });
}
