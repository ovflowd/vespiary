import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { assertCandidate } from '../reviewed-range.mjs';
import { lab } from './queue-lab.mjs';
/** @import {Lab} from './queue-lab.mjs' */

const checks = [['npm', 'test']];
const differs = /differs from the reviewed change in .*(?:app|main)/;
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
 * @param {'target'|'work'} by - Who renames the file
 * @returns {Promise<{ id: string; head: string; }>}
 */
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
      const approved = verdict === 'APPROVED';
      // The target took back what the work starts on, so a person is asked.
      const replies = { verdict, approve: approved };
      const { entry, reviews, asked } = await repo.drain(item.id, replies);
      if (approved) {
        assert.match(String(asked), /no approved work reaches/);
      }
      assert.equal(entry.state, approved ? 'landed' : 'failed', entry.reason);
      assert.equal(reviews, Number(conflicts));
      if (conflicts) {
        assert.ok(entry.repair?.report.files.includes('main'));
      } else {
        assert.match(String(entry.reason), differs);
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
  async 'a landed file after it renamed that'(repo) {
    const { work, commit, root } = repo;
    const start = await commit('start', { other: 'other\n' });
    await work('switch', '-qc', 'topic');
    await commit('first', { app: page({}) });
    await work('switch', '-qc', 'target');
    await move(repo);
    await work('switch', '-q', 'topic');
    await commit('next', { next: 'next\n' });
    await work('merge', '-q', '--no-edit', 'target');
    const head = await work('rev-parse', 'HEAD');
    await work('switch', '-q', 'target');
    await rm(join(root, 'main'));
    await commit('delete', {});
    return { start, head };
  },
  async 'its own change to a file it renamed, which the work had copied'(repo) {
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
};

for (const [name, build] of Object.entries(reverted)) {
  for (const mergeMethod of ['squash', 'keep', 'rebase']) {
    const linear = !name.startsWith('a landed file');
    if (mergeMethod === 'rebase' && !linear) {
      continue;
    }
    it(`reviews the result when the target took back ${name} (${mergeMethod})`, async () => {
      await using t = await createTestServices();
      const repo = await lab(t, { checks, mergeMethod });
      const { start, head } = await build(repo);
      await repo.publish('HEAD');
      const before = await repo.run('rev-parse', 'main');
      await repo.work('switch', '-q', '--detach', head);
      const item = await repo.submit(start);
      await repo.review(item);
      const { entry, reviews } = await repo.drain(item.id);
      assert.equal(entry.state, 'failed', entry.reason);
      assert.match(String(entry.reason), /review rejected.* in .*(?:app|main)/);
      assert.equal(reviews, 1);
      const after = await repo.run('rev-parse', 'main');
      assert.equal(after, before);
    });
  }
}

for (const conflicts of [true, false]) {
  it(`reviews a change that lands in a file the target renamed (conflicts ${conflicts})`, async () => {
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
    const { entry, reviews } = await drain(item.id, { verdict: 'APPROVED' });
    if (!conflicts) {
      assert.equal(entry.state, 'failed');
      assert.match(String(entry.reason), differs);
      return;
    }
    assert.equal(entry.state, 'landed', entry.reason);
    assert.equal(reviews, 1);
    const text = await run('show', 'main:main');
    const all = page({ 5: ['other'], 12: ['later'], 20: ['wanted'] });
    assert.equal(`${text}\n`, all);
  });
}

it('never moves a change from one file to a similar one unseen', async () => {
  const [old, other] = ['old', 'other'].map(name => page({ 0: [name] }));
  const fixed = page({ 0: ['old'], 10: ['fix'] });
  /** @type {[Record<string,string|null>,Record<string,string|null>][]} */
  const sides = [
    [{ app: null, main: other }, { app: fixed }],
    [{ app: fixed }, { app: null, main: other }],
  ];
  for (const [approved, target] of sides) {
    await using t = await createTestServices();
    const repo = await lab(t, { checks, conflicts: false });
    const { work, commit, publish, submit, review, drain, root } = repo;
    /** @param {string} name - Subject
     * @param {Record<string,string|null>} files - New content, or none
     * @returns {Promise<string>}
     */
    async function change(name, files) {
      /** @type {Record<string,string>} */
      const present = {};
      for (const [path, text] of Object.entries(files)) {
        if (text === null) {
          await rm(join(root, path));
        } else {
          present[path] = text;
        }
      }
      return commit(name, present);
    }
    const start = await commit('start', { app: old });
    await change('target', target);
    await publish('HEAD');
    await work('switch', '-qc', 'topic', start);
    await change('approved', approved);
    const item = await submit(start);
    await review(item);
    const { entry } = await drain(item.id);
    assert.equal(entry.state, 'failed');
    assert.match(String(entry.reason), differs);
  }
});

it('shows a renamed file of 27 KB to the reviewer', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { checks });
  const { work, commit, publish, submit, review, drain } = repo;
  const lines = Array.from(
    { length: 700 },
    (_, i) => `setting ${i} is ${i ** 3 * 1e12}`
  );
  const start = await commit('start', { app: `${lines.join('\n')}\n` });
  await work('switch', '-qc', 'target');
  await move(repo);
  await publish('HEAD');
  await work('switch', '-qc', 'topic', start);
  await commit('work', { wanted: 'wanted\n' });
  await work('merge', '-q', '--no-edit', 'target');
  await commit('edit', { main: `${lines.with(300, 'approved').join('\n')}\n` });
  const item = await submit(start);
  await review(item);
  const { entry, reviews } = await drain(item.id, { verdict: 'APPROVED' });
  assert.equal(entry.state, 'landed', entry.reason);
  assert.equal(reviews, 1);
  const comparison = String(entry.repair?.report.comparison);
  assert.ok(comparison.length < 2000);
  const { approved, actual } = JSON.parse(comparison);
  assert.match(approved, /^rename from app$/m);
  assert.match(actual, /^\+approved$/m);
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
      /differs from the reviewed change in other\./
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
    differs
  );
});

for (const [name, reviewedApp, targetMain] of /** @type {const} */ ([
  ['the reviewed deletion of', null, page({})],
  ['a conflicting change to', page({ 5: ['wanted'] }), page({ 5: ['target'] })],
])) {
  it(`refuses a candidate without ${name} a file the target renamed`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, {});
    const { work, commit, root } = repo;
    const start = await commit('start', { app: page({}) });
    await work('switch', '-qc', 'topic');
    if (reviewedApp === null) {
      await rm(join(root, 'app'));
    }
    const reviewed = await commit('approved', {
      ...(reviewedApp && { app: reviewedApp }),
      wanted: 'wanted\n',
    });
    await work('switch', '-qc', 'target', start);
    await work('mv', 'app', 'main');
    const expected = await commit('move', { main: targetMain });
    const candidate = await commit('candidate', { wanted: 'wanted\n' });
    const tree = `${candidate}^{tree}`;
    await assert.rejects(
      offer(repo, { expected, tree, reviewed, reviewedBase: start }),
      differs
    );
  });
}
