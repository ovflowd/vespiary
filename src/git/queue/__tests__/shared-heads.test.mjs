import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { which } from '#cli/system.mjs';
import { createTestServices } from '#test/services.mjs';

import { eachQueue } from '../each-queue.mjs';
import { sweep } from '../equivalence.mjs';
import { policyFor } from '../policy.mjs';
import { readLane } from '../state.mjs';
import { lab, submitAll } from './queue-lab.mjs';

/** @import { TestServices } from '#test/types.d.ts' */

/** Puts a `git` in front of the daemon's that notes each `ls-remote`.
 * @param {TestServices} t - Services
 * @param {Awaited<ReturnType<typeof lab>>} repo - Fixture
 * @returns {Promise<()=>Promise<number>>} How often the remote was asked */
async function counting(t, { ctx }) {
  const bin = join(t.paths.home, 'shim');
  const log = join(bin, 'asked');
  const real = await which('git', process.env);
  await mkdir(bin);
  await writeFile(log, '');
  await writeFile(
    join(bin, 'git'),
    `#!/bin/sh\ncase " $* " in *" ls-remote --heads "*) echo >>'${log}';; esac\nexec '${real}' "$@"\n`
  );
  await chmod(join(bin, 'git'), 0o755);
  ctx.env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  return async () => {
    const text = await readFile(log, 'utf8');
    return text.length;
  };
}

it(
  'asks a remote once for the lanes of a pass, and again for a branch it lacks',
  { skip: process.platform === 'win32' },
  async () => {
    await using t = await createTestServices();
    const repo = await lab(t, { checks: [['npm', 'test']] });
    const { ctx, p } = repo;
    await submitAll(repo, ['a']);
    const asked = await counting(t, repo);
    const policy = await policyFor(ctx, p);
    const heads = new Map();
    // Kept between the looks, as a saved lane keeps what was compared.
    const lane = await readLane(ctx, p);
    /** @returns {Promise<string[]>} States after one lane's look */
    const look = async () => {
      await sweep(ctx, p, lane, { ...policy, heads });
      return lane.entries.map(e => e.state);
    };

    const first = await look();
    await look();
    const once = await asked();
    assert.equal(once, 1);

    // As if the branch had been pushed after the remote answered.
    heads.get(p.source)?.delete(`refs/heads/${lane.entries[0]?.sourceBranch}`);
    const later = await look();
    const twice = await asked();
    assert.equal(twice, 2);
    assert.deepEqual(later, first);
  }
);

it(
  'asks again for a lane with work to compare, whose target may have moved',
  { skip: process.platform === 'win32' },
  async () => {
    await using t = await createTestServices();
    const repo = await lab(t, { checks: [['npm', 'test']] });
    const { ctx, p, work, commit } = repo;
    await submitAll(repo, ['a']);
    const policy = await policyFor(ctx, p);
    const heads = new Map();
    const first = await readLane(ctx, p);
    await sweep(ctx, p, first, { ...policy, heads });

    await commit('later', { later: 'later\n' });
    await work('push', '-q', 'origin', 'HEAD:main');
    const tip = await work('rev-parse', 'HEAD');
    // Newly approved work, which the other lane did not see.
    const lane = await readLane(ctx, p);
    for (const entry of lane.entries) {
      delete entry.inspected;
    }
    /** @type {unknown[]} */
    const warned = [];
    ctx.log.warn = (/** @type {unknown} */ line) => warned.push(line);
    await sweep(ctx, p, lane, { ...policy, heads });

    assert.deepEqual(warned, []);
    assert.deepEqual(
      lane.entries.map(e => e.inspected),
      [tip]
    );
  }
);

it('gives the lanes of a project one place for what the remote said', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { baseBranches: ['main', 'next'] });
  /** @type {unknown[]} */
  const given = [];
  await eachQueue(repo.ctx, async (_ctx, _p, _base, heads) => {
    given.push(heads);
  });
  assert.equal(given.length, 2);
  assert.equal(given[0], given[1]);
});
