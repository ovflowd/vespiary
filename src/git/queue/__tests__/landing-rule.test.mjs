import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { control } from '../control.mjs';
import { lanes } from '../merge.mjs';
import { processProject } from '../processor.mjs';
import { assertCandidate } from '../reviewed-range.mjs';
import { readLane, saveLane } from '../state.mjs';
import {
  checks,
  policies,
  differs,
  options,
  offer,
  parks,
  landsAfterReview,
} from './landing-rule-lab.mjs';
import { lab } from './queue-lab.mjs';

/** @import { Lab } from './queue-lab.mjs' */

/** Histories in which the target took back something that the work changes on
 * its own. The review showed that change, so it lands. Each ends on the target.
 * @type {Record<string,(repo:Lab)=>Promise<{start:string,files:Record<string,string>}>>} */
const ownChanges = {
  async 'one of two lines the target deleted and restored'({ commit, work }) {
    const file = 'alpha\nbar\nbeta\n';
    const start = await commit('start', { file });
    await commit('delete', { file: 'bar\n' });
    await work('revert', '--no-edit', 'HEAD');
    await work('branch', 'target');
    await work('switch', '-qc', 'topic', start);
    await commit('approved', { file: 'bar\nbeta\n' });
    return { start, files: { file: 'bar\nbeta\n' } };
  },
  async 'a file the target deleted and restored'({ commit, work }) {
    const start = await commit('start', { document: 'important\n' });
    await work('rm', '-q', 'document');
    const deletion = await commit('delete upstream', {});
    await work('switch', '-qc', 'topic', start);
    await commit('next', { next: 'next\n' });
    await work('cherry-pick', deletion);
    await work('switch', '-qc', 'target', deletion);
    await work('revert', '--no-edit', deletion);
    return { start, files: { next: 'next\n' } };
  },
  async 'a first part that landed as a squash and was reverted'({
    commit,
    work,
  }) {
    const start = await commit('start', { document: 'one\ntwo\n' });
    await work('switch', '-qc', 'topic');
    await commit('first half', { document: 'two\n' });
    await work('switch', '-qc', 'target', start);
    await work('merge', '-q', '--squash', 'topic');
    await commit('landed', {});
    await work('revert', '--no-edit', 'HEAD');
    await work('switch', '-q', 'topic');
    await commit('next', { next: 'next\n' });
    return { start, files: { document: 'two\n', next: 'next\n' } };
  },
  async 'its copy of a file the target removed, under a new name'({
    commit,
    work,
  }) {
    const start = await commit('start', {});
    const add = await commit('target adds', { helper: 'helper\n' });
    await work('switch', '-qc', 'topic', start);
    await commit('next', { next: 'next\n' });
    await work('cherry-pick', add);
    await work('mv', 'helper', 'util');
    await commit('rename', {});
    await work('switch', '-qc', 'target', add);
    await work('revert', '--no-edit', add);
    return { start, files: { next: 'next\n', util: 'helper\n' } };
  },
};

for (const { mergeMethod, conflicts } of policies) {
  for (const [name, build] of Object.entries(ownChanges)) {
    it(`lands exactly the reviewed change of ${name} (${mergeMethod}, conflicts ${conflicts})`, async () => {
      await using t = await createTestServices();
      const repo = await lab(t, { mergeMethod, conflicts, checks });
      const { work, publish, submit, review, drain, run } = repo;
      const { start, files } = await build(repo);
      await publish('target');
      await work('switch', '-q', 'topic');
      const item = await submit(start);
      await review(item);
      const { entry, reviews } = await drain(item.id);
      assert.equal(entry.state, 'landed', entry.reason);
      assert.equal(reviews, 0);
      const names = await run('ls-tree', '--name-only', 'main');
      assert.deepEqual(names.split('\n'), Object.keys(files).toSorted());
      for (const [path, text] of Object.entries(files)) {
        const landed = await run('show', `main:${path}`);
        assert.equal(`${landed}\n`, text);
      }
    });
  }
}

for (const conflicts of [true, false]) {
  for (const temporary of ['addition', 'removal', 'swap']) {
    it(`never undoes an independent target change with a rebase unseen (temporary ${temporary}, conflicts ${conflicts})`, async () => {
      await using t = await createTestServices();
      const repo = await lab(t, { mergeMethod: 'rebase', conflicts, checks });
      const { commit, work, publish, submit, review } = repo;
      const swapped = { document: '0\n100\n' };
      const start = await commit(
        'start',
        temporary === 'addition' ? {} : { document: '100\n0\n' }
      );
      /**
       * @param {string} subject - Distinct histories even within one second
       * @returns {Promise<string>}
       */
      async function change(subject) {
        if (temporary === 'removal') {
          await work('rm', '-q', 'document');
        }
        return commit(subject, temporary === 'removal' ? {} : swapped);
      }
      await change('temporary');
      if (temporary === 'addition') {
        await work('rm', '-q', 'document');
      }
      await commit('next', {
        next: 'next\n',
        ...{
          addition: {},
          removal: { document: '100\n0\n' },
          swap: { document: '0\n0\n' },
        }[temporary],
      });
      const item = await submit(start);
      await review(item);
      await work('switch', '-qc', 'target', start);
      await change('independent');
      await publish('HEAD');
      const expected = await work('rev-parse', 'HEAD');
      await (conflicts
        ? landsAfterReview(repo, item.id)
        : parks(repo, item.id));

      await work('switch', '-qf', 'target');
      await work('cherry-pick', item.head);
      const head = await work('rev-parse', 'HEAD');
      await assert.rejects(
        assertCandidate(options(repo), {
          expected,
          head,
          method: 'rebase',
          reviewed: item.head,
          reviewedBase: start,
        }),
        differs
      );
    });
  }
}

it('leaves an unlanded parent out of merged work', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, {});
  const { commit, work, publish, submit } = repo;
  const start = await commit('start', { file: 'one\n' });
  const parent = await commit('parent', { first: 'first\n' });
  await work('switch', '-qc', 'upstream', start);
  const expected = await commit('other', { other: 'other\n' });
  await work('switch', '-qC', 'topic', parent);
  await commit('approved', { wanted: 'wanted\n' });
  await work('merge', '-q', '--no-edit', 'upstream');
  await publish('upstream');
  const { head } = await submit(parent);
  /** @param {Record<string,string>} files - Candidate content */
  async function verify(files) {
    await work('switch', '-qC', 'candidate', expected);
    const candidate = await commit('candidate', files);
    await offer(repo, {
      mergeMethod: 'squash',
      expected,
      tree: `${candidate}^{tree}`,
      reviewed: head,
      reviewedBase: parent,
    });
  }
  const part = { wanted: 'wanted\n' };
  await verify(part);
  await assert.rejects(verify({ ...part, first: 'first\n' }), differs);
});

/** The target moved a line that the work deletes or moves. Git merges that
 * without a conflict and leaves out the reviewed deletion.
 * @type {Record<string,{files:Record<string,string>,nothing?:boolean}>} */
const movedLines = {
  'deletes it': { files: { file: 'a\nb\nc\nd\ne\n' }, nothing: true },
  'deletes it and changes another file': {
    files: { file: 'a\nb\nc\nd\ne\n', wanted: 'wanted\n' },
  },
  'moves it elsewhere': { files: { file: 'a\nb\nold\nc\nd\ne\n' } },
};

for (const { mergeMethod, conflicts } of policies) {
  for (const [name, { files, nothing }] of Object.entries(movedLines)) {
    it(`notices that the target moved a line when the work ${name} (${mergeMethod}, conflicts ${conflicts})`, async () => {
      await using t = await createTestServices();
      const repo = await lab(t, { checks, conflicts, mergeMethod });
      const { commit, work, publish, submit, review, drain } = repo;
      const start = await commit('start', { file: 'a\nold\nb\nc\nd\ne\n' });
      await work('switch', '-qc', 'topic');
      await commit('approved', files);
      const item = await submit(start);
      await review(item);
      await work('switch', '-qc', 'target', start);
      await commit('move', { file: 'a\nb\nc\nd\ne\nold\n' });
      await publish('HEAD');
      if (!conflicts) {
        await parks(repo, item.id);
      } else if (nothing) {
        // There is nothing to review either.
        const { entry, reviews } = await drain(item.id);
        assert.equal(entry.state, 'failed', entry.reason);
        assert.match(String(entry.reason), /range changes nothing/);
        assert.equal(reviews, 0);
      } else {
        await landsAfterReview(repo, item.id);
      }
    });
  }
}

it('offers another try if only the stored candidate cannot land', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, {});
  const { ctx, p, commit, publish, submit, review, drain, run } = repo;
  const start = await commit('start', { file: 'one\n' });
  await publish('HEAD');
  const parent = await commit('unlanded', { parent: 'parent\n' });
  await commit('approved', { wanted: 'wanted\n' });
  const item = await submit(parent);
  await review(item);
  const old = await readLane(ctx, p);
  const lane = structuredClone(old);
  // An older version fast-forwarded such a head to the target.
  Object.assign(lane.entries[0], {
    state: 'needs decision',
    direct: true,
    base: start,
    candidate: item.head,
    checkedBase: start,
    checkedHead: item.head,
    branch: `vespiary/${item.id}`,
    checks: [],
    results: [],
    baseline: [],
  });
  await saveLane(ctx, old, lane);
  const refused = await drain(item.id, { approve: true });
  assert.match(String(refused.asked), /was not compared with main/);
  assert.equal(refused.entry.state, 'failed');
  await processProject(ctx, p);
  const [current] = await lanes(ctx);
  assert.equal(current.entries[0].unchanged, false);
  await control(ctx, { action: 'retry', id: item.id }, 'owner', true);
  // Built again, it stands on a commit that nobody approved.
  const { entry, reviews, asked } = await drain(item.id, { approve: true });
  assert.match(String(asked), /no approved work reaches/);
  assert.equal(entry.state, 'landed', entry.reason);
  assert.equal(reviews, 0);
  const files = await run('ls-tree', '--name-only', 'main');
  assert.deepEqual(files.split('\n'), ['file', 'wanted']);
});
