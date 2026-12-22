import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { assertCandidate } from '../reviewed-range.mjs';
import { lab } from './queue-lab.mjs';
/** @import {Lab} from './queue-lab.mjs' */

const checks = [['npm', 'test']];
const body = Array.from({ length: 24 }, (_, i) => `const v${i} = ${i};`);

/** @param {Record<number,string[]>} edits - New lines by position
 * @returns {string} A long file, so that Git recognizes it by another name */
const page = edits =>
  body.flatMap((line, i) => (edits[i] ?? [line]).map(s => `${s}\n`)).join('');

/** @param {Lab} repo - Checkout
 * @returns {Promise<string>} Commit that renames the file */
async function move({ work, commit }) {
  await work('mv', 'app', 'main');
  return commit('move', {});
}

/** The work holds a line that the target took out, and the review starts at a
 * version that already had the line.
 * @param {Lab} repo - Checkout
 * @param {'target'|'work'} by - Who renames the file */
async function keepsRemovedLine(repo, by) {
  const { work, commit, publish, submit } = repo;
  const start = await commit('start', { app: page({}) });
  const first = await commit('first', { app: page({ 5: ['limit'] }) });
  await work('switch', '-qc', 'target', start);
  await commit('landed', { app: page({ 5: ['limit'] }) });
  await commit('remove', { app: page({ 5: [] }) });
  await work('switch', '-qc', 'topic', first);
  await work('merge', '-q', '--no-commit', '-s', 'ours', 'target');
  await work('commit', '-q', '-m', 'take the target');
  await commit('next', { next: 'next\n' });
  if (by === 'work') {
    await move(repo);
  }
  const item = await submit(first);
  await work('switch', '-q', 'target');
  if (by === 'target') {
    await move(repo);
  }
  await publish('HEAD');
  return item;
}

for (const by of /** @type {const} */ (['target', 'work'])) {
  for (const verdict of ['APPROVED', 'BLOCKER', 'none']) {
    it(`reviews work again that restores a line in a file the ${by} renamed (verdict ${verdict})`, async () => {
      await using t = await createTestServices();
      const conflicts = verdict !== 'none';
      const repo = await lab(t, { checks, conflicts });
      const item = await keepsRemovedLine(repo, by);
      await repo.review(item);
      const { entry, reviews } = await repo.drain(item.id, { verdict });
      const approved = verdict === 'APPROVED';
      assert.equal(entry.state, approved ? 'landed' : 'failed', entry.reason);
      assert.equal(reviews, Number(conflicts));
      if (conflicts) {
        assert.ok(entry.repair?.report.files.includes('main'));
      } else {
        assert.match(String(entry.reason), /review did not show, in .*main/);
      }
    });
  }
}

/** Histories in which the target took back a change the work holds, and the
 * file has another name by now. Each ends on the target.
 * @type {Record<string,(repo:Lab)=>Promise<{start:string,head:string}>>} */
const reverted = {
  async 'a landed part before it renamed the file'(repo) {
    const { work, commit } = repo;
    const start = await commit('start', { app: page({}) });
    await work('switch', '-qc', 'topic');
    const first = await commit('first', { app: page({ 5: ['limit'] }) });
    const head = await commit('next', { next: 'next\n' });
    await work('switch', '-qc', 'target', start);
    await commit('other', { other: 'other\n' });
    await work('merge', '-q', '--no-edit', first);
    await work('revert', '--no-edit', '-m1', 'HEAD');
    await move(repo);
    return { start, head };
  },
  async 'a landed part after both sides renamed the file'(repo) {
    const { work, commit } = repo;
    const start = await commit('start', { app: page({}) });
    await work('switch', '-qc', 'topic');
    await commit('first', { app: page({ 5: ['limit'] }) });
    const moved = await move(repo);
    const head = await commit('next', { next: 'next\n' });
    await work('switch', '-qc', 'target', start);
    await commit('other', { other: 'other\n' });
    await work('merge', '-q', '--no-edit', moved);
    await commit('remove', { main: page({}) });
    return { start, head };
  },
  async 'its own change that the work had copied'(repo) {
    const { work, commit } = repo;
    const start = await commit('start', { app: page({}) });
    await work('switch', '-qc', 'target');
    const change = await commit('change', { app: page({ 5: ['limit'] }) });
    await work('switch', '-qc', 'topic', start);
    await commit('approved', { next: 'next\n' });
    await work('cherry-pick', change);
    const head = await work('rev-parse', 'HEAD');
    await work('switch', '-q', 'target');
    await work('revert', '--no-edit', change);
    await move(repo);
    return { start, head };
  },
  async 'its own change that the work had copied to the new name'(repo) {
    const { work, commit } = repo;
    const start = await commit('start', { app: page({}) });
    await work('switch', '-qc', 'target');
    const change = await commit('change', { app: page({ 5: ['limit'] }) });
    await work('switch', '-qc', 'topic', start);
    await move(repo);
    await work('cherry-pick', change);
    const head = await work('rev-parse', 'HEAD');
    await work('switch', '-q', 'target');
    await work('revert', '--no-edit', change);
    return { start, head };
  },
};

for (const [name, build] of Object.entries(reverted)) {
  for (const mergeMethod of ['squash', 'keep', 'rebase']) {
    it(`asks when the target took back ${name} (${mergeMethod})`, async () => {
      await using t = await createTestServices();
      const repo = await lab(t, { checks, mergeMethod });
      const { start, head } = await build(repo);
      await repo.publish('HEAD');
      const before = await repo.run('rev-parse', 'main');
      await repo.work('switch', '-q', '--detach', head);
      const item = await repo.submit(start);
      await repo.review(item);
      const { entry, reviews } = await repo.drain(item.id, {
        verdict: 'APPROVED',
      });
      assert.equal(entry.state, 'failed', entry.reason);
      assert.match(
        String(entry.reason),
        /restore a change the target removed.* in .*(?:app|main).*cannot tell/
      );
      assert.equal(reviews, 0, 'asked a model instead of the owner');
      const after = await repo.run('rev-parse', 'main');
      assert.equal(after, before);
    });
  }
}

for (const conflicts of [true, false]) {
  it(`lands separate changes to a file the target renamed without asking (conflicts ${conflicts})`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, { checks, conflicts });
    const { work, commit, publish, submit, review, drain, run } = repo;
    const start = await commit('start', { app: page({}) });
    await work('switch', '-qc', 'topic');
    await commit('approved', { app: page({ 20: ['wanted'] }) });
    await work('switch', '-qc', 'target', start);
    await commit('other', { app: page({ 5: ['other'] }) });
    await work('switch', '-q', 'topic');
    await work('merge', '-q', '--no-edit', 'target');
    const item = await submit(start);
    await work('switch', '-q', 'target');
    await move(repo);
    await commit('later', { main: page({ 5: ['other'], 12: ['later'] }) });
    await publish('HEAD');
    await review(item);
    const { entry, reviews } = await drain(item.id);
    assert.equal(entry.state, 'landed', entry.reason);
    assert.equal(reviews, 0);
    const text = await run('show', 'main:main');
    const all = page({ 5: ['other'], 12: ['later'], 20: ['wanted'] });
    assert.equal(`${text}\n`, all);
  });
}

it('asks when a conflict repair in a renamed file restores a line the target removed', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { checks, conflicts: true });
  const { work, commit, publish, submit, review, drain, run } = repo;
  const start = await commit('start', { app: page({}) });
  await work('switch', '-qc', 'target');
  await commit('add', { app: page({ 5: ['limit', 'rest'] }) });
  await work('switch', '-qc', 'topic', start);
  await work('merge', '-q', '--ff-only', 'target');
  await commit('approved', { app: page({ 5: ['limit', 'wanted', 'limit'] }) });
  const item = await submit(start);
  await work('switch', '-q', 'target');
  await commit('remove', { app: page({ 5: ['changed'] }) });
  await move(repo);
  await publish('HEAD');
  await review(item);
  const before = await run('rev-parse', 'main');
  const { entry, reviews } = await drain(item.id, {
    answers: [['changed\nwanted\nlimit\n']],
    verdict: 'APPROVED',
  });
  assert.equal(entry.state, 'failed', entry.reason);
  assert.match(String(entry.reason), /restore a change .* in main\./);
  assert.equal(reviews, 0);
  const after = await run('rev-parse', 'main');
  assert.equal(after, before);
});

/** Hand the leader a candidate that another node built.
 * @param {Lab} repo - Checkout
 * @param {{expected:string,tree:string,reviewed:string,reviewedBase:string,repaired?:string[]}} candidate - Content and reviewed range */
async function offer({ work, root, t }, { tree, ...target }) {
  const parent = target.expected;
  const head = await work('commit-tree', tree, '-p', parent, '-m', 'candidate');
  const env = { PATH: process.env.PATH ?? '', HOME: t.paths.home };
  await assertCandidate({ cwd: root, env }, { ...target, head });
}

it('refuses a repaired candidate that does not name every unseen file', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, {});
  const { work, commit } = repo;
  const start = await commit('start', { other: 'one\n' });
  await work('switch', '-qc', 'target');
  const expected = await commit('other', { other: 'two\n' });
  await work('switch', '-qc', 'topic', start);
  await commit('approved', { wanted: 'wanted\n' });
  await work('merge', '-q', '--no-edit', 'target');
  const reviewed = await commit('settle', { other: 'one\n' });
  const tree = `${reviewed}^{tree}`;
  const target = { expected, tree, reviewed, reviewedBase: start };
  for (const repaired of [undefined, [], ['wanted']]) {
    await assert.rejects(
      offer(repo, { ...target, repaired }),
      /review did not show, in other\./
    );
  }
  await offer(repo, { ...target, repaired: ['other'] });
});

it('refuses a candidate that brings back a file the target deleted, under the new name', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, {});
  const { work, commit } = repo;
  const start = await commit('start', { app: page({}) });
  await work('switch', '-qc', 'target');
  await work('rm', '-q', 'app');
  const expected = await commit('delete', { other: 'other\n' });
  await work('switch', '-qc', 'topic', start);
  const reviewed = await move(repo);
  await work('switch', '-qc', 'candidate', expected);
  const candidate = await commit('candidate', { main: page({}) });
  await assert.rejects(
    offer(repo, {
      expected,
      tree: `${candidate}^{tree}`,
      reviewed,
      reviewedBase: start,
    }),
    /Candidate differs from the reviewed change in main/
  );
});
