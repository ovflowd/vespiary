import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { cluster, landed, SATELLITE } from '../../__tests__/lending-lab.mjs';
import { control } from '../control.mjs';
import { processProject } from '../processor.mjs';
import { readLane } from '../state.mjs';
import { submitAll } from './queue-lab.mjs';

/** @import {TestServices} from '#test/types.d.ts' */
/** @import {Entry} from '../types.d.ts' */

/** The node with the key takes no jobs: it is drained and its limit is 0.
 * @param {TestServices} t - Scratch home of that node
 * @param {Awaited<ReturnType<typeof cluster>>['repo']} repo - Fixture
 * @param {{drained:boolean}} how - Whether it is also drained */
const idle = async (t, repo, { drained }) => {
  // The fixture has no config, which says how many jobs this node runs.
  repo.ctx.config = /** @type {any} */ ({ cluster: { capacity: null } });
  await t.services.settings.update('swarm', { maxConcurrentJobs: 0 });
  await t.services.nodes.setDraining(t.nodeId, drained, { by: 'test' });
};

/** A reviewed change and a target that both rewrote one line of a file.
 * @param {Awaited<ReturnType<typeof cluster>>['repo']} repo - Fixture
 * @param {string} file - The file
 * @returns {Promise<string>} The queued entry */
const conflicting = async (repo, file) => {
  const { commit, work, publish, submit, review } = repo;
  const start = await commit('start', { [file]: 'top\nmid\nend\n' });
  await publish('HEAD');
  await commit('work', { [file]: 'top\nwork\nend\n' });
  const item = await submit(start);
  await review(item);
  await work('switch', '-qC', 'target', start);
  await commit('target', { [file]: 'top\ntarget\nend\n' });
  await publish('HEAD');
  return item.id;
};

/** A satellite wrote and reviewed the repair, so no standing approval covers
 * it. Works the queue until it asks a person.
 * @param {Awaited<ReturnType<typeof cluster>>['repo']} repo - Fixture
 * @param {string} id - Queued entry
 * @param {string[]} answer - Resolved text of the conflict
 * @returns {Promise<Entry>} The waiting entry */
const untilAsked = async (repo, id, answer) => {
  const answers = [answer];
  for (let i = 0; i < 40; i++) {
    await processProject(repo.ctx, repo.p);
    const lane = await readLane(repo.ctx, repo.p);
    const entry = lane.entries.find(item => item.id === id);
    if (entry?.reason?.includes('A satellite took part')) {
      return entry;
    }
    await repo.serve(async job => {
      if (job.title.startsWith('Lightweight review')) {
        return 'APPROVED';
      }
      return job.metadata.hunkOnly
        ? JSON.stringify(answers.shift() ?? [])
        : undefined;
    });
  }
  return assert.fail('The queue never asked for a person');
};

describe('a node with the key that takes no jobs', () => {
  it('signs a clean candidate that another node builds, and it lands', async test => {
    await using t = await createTestServices();
    const { repo, seen, lentRows } = await cluster(t, test, {});
    await idle(t, repo, { drained: true });
    const { a: id } = await submitAll(repo, ['a']);
    const { entry } = await repo.drain(id);
    assert.equal(entry.state, 'landed', entry.reason);
    assert.deepEqual(seen.refused, []);
    assert.deepEqual(seen.built, [['Integrate', SATELLITE]]);
    const rows = await lentRows();
    const commits = await landed(repo);
    assert.deepEqual(
      rows.map(row => [row.commit, row.node]),
      [[commits.at(-1), SATELLITE]]
    );
    const verified = await repo.run(
      '-c',
      `gpg.ssh.allowedSignersFile=${join(t.paths.home, 'none')}`,
      'log',
      '--format=%G?',
      '-1',
      'main'
    );
    assert.doesNotMatch(verified, /N/, 'the landed commit is signed');
  });

  it('builds a candidate with a repaired conflict itself, with Git alone', async test => {
    await using t = await createTestServices();
    const { repo, seen, lentRows } = await cluster(t, test, {
      repairModels: ['claude', 'codex'],
      maxRepairAttempts: 1,
    });
    await idle(t, repo, { drained: true });
    const id = await conflicting(repo, 'file');
    const waiting = await untilAsked(repo, id, ['target\nwork\n']);
    assert.ok(seen.built.length > 0);
    assert.ok(seen.built.every(([, node]) => node === t.nodeId));
    const rows = await lentRows();
    assert.deepEqual(rows, [], 'no other node got a signature');
    const { base: expected, candidate } = waiting;
    const yes = /** @type {const} */ ({
      action: 'approve',
      id,
      expected,
      candidate,
    });
    await control(repo.ctx, yes, 'person:operator', true);
    const { entry } = await repo.drain(id);
    assert.equal(entry.state, 'landed', entry.reason);
  });

  for (const [drained, why] of /** @type {const} */ ([
    [true, 'it is drained'],
    [false, 'its job limit is 0'],
  ])) {
    it(`fails an entry whose files a command of the repository writes (${why})`, async test => {
      await using t = await createTestServices();
      const { repo, seen } = await cluster(t, test, {});
      await idle(t, repo, { drained });
      // The shipped rules regenerate this file with a command.
      const id = await conflicting(repo, 'package-lock.json');
      const { entry } = await repo.drain(id);
      assert.equal(entry.state, 'failed');
      assert.equal(
        entry.reason,
        `Conflicts with main in package-lock.json: only node n_test, which holds the project's signing key, may run the command that regenerates them, but it takes no jobs (${why}). Let it take jobs and retry, or turn off requireSignature so that another node builds it.`
      );
      assert.equal(entry.settled, undefined, 'a retry stays on offer');
      assert.ok(
        seen.built.every(([step]) => step === 'Integrate'),
        'no job that regenerates files ran anywhere'
      );
      const queued = await t.services.jobs.list({ state: 'queued' });
      assert.deepEqual(queued, [], 'and none waits');
    });
  }
});
