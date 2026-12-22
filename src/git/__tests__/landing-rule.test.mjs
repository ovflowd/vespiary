import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { assertCandidate } from '../reviewed-range.mjs';
import { lab } from './queue-lab.mjs';
/** @import {Lab} from './queue-lab.mjs' */

const methods = /** @type {const} */ (['squash', 'rebase', 'keep']);
const checks = [['npm', 'test']];

/** @param {Lab} repo - Checkout
 * @returns {import('#executor/types.d.ts').GitOptions} Git access of a leader */
const options = ({ root, t }) => ({
  cwd: root,
  env: { PATH: process.env.PATH ?? '', HOME: t.paths.home },
});

/** Hand the leader a candidate an executor without the rule could send.
 * @param {Lab} repo - Checkout
 * @param {{mergeMethod:string,expected:string,tree:string,reviewed:string,reviewedBase:string}} candidate - Content and reviewed range */
async function offer(repo, candidate) {
  const { mergeMethod, expected, tree, reviewed, reviewedBase } = candidate;
  const parents = mergeMethod === 'keep' ? ['-p', reviewed] : [];
  const head = await repo.work(
    'commit-tree',
    tree,
    '-p',
    expected,
    ...parents,
    '-m',
    'candidate'
  );
  const target = { expected, head, method: mergeMethod };
  await assertCandidate(options(repo), { ...target, reviewed, reviewedBase });
}

/** The queue stops without asking a model, and the target stays as it is.
 * @param {Lab} repo - Fixture
 * @param {string} id - Queue entry
 * @param {RegExp} reason - Why the queue stops
 * @returns {Promise<string>} Target commit */
async function parks({ run, drain }, id, reason) {
  const before = await run('rev-parse', 'main');
  const { entry, reviews } = await drain(id, { verdict: 'APPROVED' });
  assert.equal(entry.state, 'failed', entry.reason);
  assert.match(String(entry.reason), reason);
  assert.equal(reviews, 0, 'asked a model instead of the owner');
  const after = await run('rev-parse', 'main');
  assert.equal(after, before);
  return before;
}

const asks =
  /restore a change the target removed.* in \S+.*The queue cannot tell/;

/** Histories in which the target took back what the work had merged. Each ends
 * on the published target and names the reviewed range and the files at stake.
 * @type {Record<string,(repo:Lab)=>Promise<{start:string,head:string,kept:string[]}>>} */
const revertedMerges = {
  async 'a restored document'({ commit, work }) {
    const start = await commit('start', { document: 'important\n' });
    await work('rm', '-q', 'document');
    const deletion = await commit('delete upstream', {});
    await work('switch', '-qc', 'topic', start);
    const feature = await commit('feature', { feature: 'feature\n' });
    await work('merge', '-q', '--no-edit', deletion);
    await work('branch', 'target');
    const head = await commit('next', { next: 'next\n' });
    await work('switch', '-q', 'target');
    await work('revert', '--no-edit', deletion);
    await work('revert', '--no-edit', feature);
    return { start, head, kept: ['document'] };
  },
  async 'one of two identical lines'({ commit, work }) {
    const middle = Array.from({ length: 30 }, (_, i) => `${i}\n`).join('');
    const line = 'important\n';
    const start = await commit('start', { document: line + middle + line });
    const deletion = await commit('first', { document: middle + line });
    await work('switch', '-qc', 'topic', start);
    const own = await commit('last', { document: line + middle });
    await work('merge', '-q', '--no-edit', deletion);
    await work('branch', 'target');
    const head = await commit('next', { next: 'next\n' });
    await work('switch', '-q', 'target');
    await work('revert', '--no-edit', deletion);
    await work('revert', '--no-edit', own);
    return { start, head, kept: ['document'] };
  },
  async 'a deletion the work had tried and undone'({ commit, work }) {
    const start = await commit('start', { document: 'important\n' });
    await work('rm', '-q', 'document');
    const deletion = await commit('delete upstream', {});
    await work('switch', '-qc', 'topic', start);
    await work('rm', '-q', 'document');
    await commit('temporary', {});
    await commit('feature', {
      document: 'important\n',
      feature: 'feature\n',
    });
    await work('merge', '-q', '--no-edit', deletion);
    await work('branch', 'target');
    const head = await commit('next', { next: 'next\n' });
    await work('switch', '-q', 'target');
    await work('revert', '--no-edit', deletion);
    await work('rm', '-q', 'feature');
    await commit('remove feature', {});
    return { start, head, kept: ['document'] };
  },
  async 'a deletion both merge bases hold'({ commit, work }) {
    const start = await commit('start', { document: 'important\n' });
    await work('rm', '-q', 'document');
    const temporary = await commit('temporary', {});
    await work('switch', '-qc', 'topic', temporary);
    await commit('feature', {
      document: 'important\n',
      feature: 'feature\n',
    });
    await work('switch', '-qc', 'target', start);
    await work('rm', '-q', 'document');
    const deletion = await commit('independent', {});
    await work('switch', '-q', 'topic');
    await work('merge', '-q', '--no-edit', deletion);
    const head = await commit('next', { next: 'next\n' });
    await work('switch', '-q', 'target');
    await work('merge', '-q', '--no-edit', temporary);
    await work('revert', '--no-edit', deletion);
    const bases = await work('merge-base', '--all', 'target', 'topic');
    assert.deepEqual(
      new Set(bases.split('\n')),
      new Set([temporary, deletion])
    );
    return { start, head, kept: ['document'] };
  },
  async 'a deletion the work took by fast-forward'({ commit, work }) {
    const start = await commit('start', { document: 'important\n' });
    await work('rm', '-q', 'document');
    const deletion = await commit('delete upstream', {});
    await work('switch', '-qc', 'topic');
    const head = await commit('next', { next: 'next\n' });
    await work('switch', '-qc', 'target', deletion);
    await work('revert', '--no-edit', deletion);
    return { start, head, kept: ['document'] };
  },
  async 'half of a first part that landed'({ commit, work }) {
    const start = await commit('start', { document: 'important\n' });
    await work('switch', '-qc', 'topic');
    await work('rm', '-q', 'document');
    const first = await commit('first part', { feature: 'feature\n' });
    const head = await commit('next', { next: 'next\n' });
    await work('switch', '-qc', 'target', first);
    await commit('restore', { document: 'important\n' });
    return { start, head, kept: ['document', 'feature'] };
  },
  async 'a renamed file'({ commit, work }) {
    const body = Array.from({ length: 20 }, (_, i) => `row ${i}\n`).join('');
    const start = await commit('start', { document: body });
    await work('mv', 'document', 'moved');
    const moved = await commit('move', {});
    await work('switch', '-qc', 'topic', start);
    await commit('feature', { feature: 'feature\n' });
    await work('merge', '-q', '--no-edit', moved);
    const head = await commit('next', { next: 'next\n' });
    await work('switch', '-qc', 'target', moved);
    await work('revert', '--no-edit', moved);
    return { start, head, kept: ['document'] };
  },
  async 'a file mode and binary content'({ commit, work }) {
    const start = await commit('start', { document: 'x\n', data: '\0old\0' });
    await work('update-index', '--chmod=+x', 'document');
    await work('commit', '-qm', 'mode');
    await work('checkout', '-q', 'HEAD', '--', 'document');
    const changed = await commit('binary', { data: '\0new\0' });
    await work('switch', '-qc', 'topic', start);
    await commit('feature', { feature: 'feature\n' });
    await work('merge', '-q', '--no-edit', changed);
    const head = await commit('next', { next: 'next\n' });
    await work('switch', '-qc', 'target', changed);
    await work('revert', '--no-edit', changed, `${changed}^`);
    return { start, head, kept: ['document', 'data'] };
  },
  async 'a cherry-picked deletion'({ commit, work }) {
    const start = await commit('start', { document: 'important\n' });
    await work('rm', '-q', 'document');
    const deletion = await commit('delete upstream', {});
    await work('switch', '-qc', 'topic', start);
    await commit('feature', { feature: 'feature\n' });
    await work('cherry-pick', deletion);
    const head = await commit('next', { next: 'next\n' });
    await work('switch', '-qc', 'target', deletion);
    await work('revert', '--no-edit', deletion);
    return { start, head, kept: ['document'] };
  },
  async 'a first part that landed as a squash'({ commit, work }) {
    const start = await commit('start', { document: 'one\ntwo\n' });
    await work('switch', '-qc', 'topic');
    await commit('first half', { document: 'two\n' });
    await commit('second half', { document: '' });
    await work('switch', '-qc', 'target', start);
    await work('merge', '-q', '--squash', 'topic');
    await commit('landed', {});
    await work('revert', '--no-edit', 'HEAD');
    await work('switch', '-q', 'topic');
    const head = await commit('next', { next: 'next\n' });
    await work('switch', '-q', 'target');
    return { start, head, kept: ['document'] };
  },
};

for (const mergeMethod of methods) {
  for (const conflicts of [true, false]) {
    for (const [name, build] of Object.entries(revertedMerges)) {
      it(`asks before undoing a revert of ${name} (${mergeMethod}, conflicts ${conflicts})`, async () => {
        await using t = await createTestServices();
        const repo = await lab(t, { mergeMethod, conflicts, checks });
        const { work, publish, submit, review, run } = repo;
        const { start, head, kept } = await build(repo);
        const target = await work('rev-parse', 'HEAD');
        await work('switch', '-q', 'topic');
        const item = await submit(start);
        assert.equal(item.head, head);
        await review(item);
        await publish(target);
        const merges = await run('rev-list', '--merges', `${start}..${head}`);
        const expected = await parks(
          repo,
          item.id,
          mergeMethod === 'rebase' && merges
            ? /The queue cannot tell|Rebase requires linear history/
            : asks
        );
        const files = await run('ls-tree', '--name-only', 'main');
        for (const path of kept) {
          assert.ok(files.split('\n').includes(path), `lost ${path}`);
        }
        const plain = await work(
          'merge-tree',
          '--write-tree',
          `--merge-base=${start}`,
          expected,
          head
        );
        if (mergeMethod === 'rebase') {
          return;
        }
        for (const tree of [plain, `${head}^{tree}`]) {
          await assert.rejects(
            offer(repo, {
              mergeMethod,
              expected,
              tree,
              reviewed: head,
              reviewedBase: start,
            }),
            asks
          );
        }
      });
    }
  }
}

for (const conflicts of [true, false]) {
  for (const temporary of ['addition', 'removal', 'swap']) {
    it(`parks a rebase that undoes an independent target change (temporary ${temporary}, conflicts ${conflicts})`, async () => {
      await using t = await createTestServices();
      const repo = await lab(t, { mergeMethod: 'rebase', conflicts, checks });
      const { commit, work, publish, submit, review } = repo;
      const swapped = { document: '0\n100\n' };
      const start = await commit(
        'start',
        temporary === 'addition' ? {} : { document: '100\n0\n' }
      );
      /** @param {string} subject - Distinct histories even within one second */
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
      const expected = await parks(
        repo,
        item.id,
        /differs from the reviewed change/
      );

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
        /differs from the reviewed change/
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
  await assert.rejects(
    verify({ ...part, first: 'first\n' }),
    /differs from the reviewed change/
  );
});

for (const landed of ['fast-forward', 'merge']) {
  it(`asks before landing reverted work again (${landed})`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, { checks });
    const { commit, work, publish, submit, review } = repo;
    const start = await commit('start', { file: 'one\n' });
    const first = await commit('first', { first: 'first\n' });
    if (landed === 'merge') {
      await work('switch', '-qc', 'target', start);
      await commit('other', { other: 'other\n' });
      await work('merge', '-q', '--no-edit', '--no-ff', first);
    } else {
      await work('switch', '-qc', 'target', first);
    }
    await work('revert', '--no-edit', first);
    await publish('HEAD');
    await work('switch', '-qC', 'topic', first);
    await commit('next', { next: 'next\n' });
    const item = await submit(start);
    await review(item);
    await parks(repo, item.id, asks);

    // The owner reviews the exact result on the current target.
    await work('switch', '-q', 'target');
    const target = await work('rev-parse', 'HEAD');
    await commit('again', { first: 'first\n', next: 'next\n' });
    const again = await submit(target);
    await review(again);
    const { entry } = await repo.drain(again.id);
    assert.equal(entry.state, 'landed', entry.reason);
    const files = await repo.run('ls-tree', '--name-only', 'main');
    assert.match(files, /^first$/m);
  });
}

it('lands a fix that was reviewed on the current target', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { checks });
  const { work, publish, submit, review, drain, run } = repo;
  const { start } = await revertedMerges['a restored document'](repo);
  await publish('HEAD');
  await work('switch', '-q', 'topic');
  const item = await submit(start);
  await review(item);
  const target = await parks(repo, item.id, asks);
  await work('switch', '-qf', 'topic');
  await work('merge', '-q', '--no-edit', 'target');
  const fix = await submit(target, item.id);
  await review(fix);
  const { entry } = await drain(fix.id);
  assert.equal(entry.state, 'landed', entry.reason);
  const files = await run('ls-tree', '--name-only', 'main');
  assert.deepEqual(files.split('\n'), ['document', 'next']);
});

for (const [name, edit] of /** @type {const} */ ([
  ['drops', { file: 'one\n' }],
  ['rewrites', { file: 'three\n' }],
])) {
  for (const verdict of ['APPROVED', 'BLOCKER', 'none']) {
    it(`reviews work again that ${name} a line of the target unseen (verdict ${verdict})`, async () => {
      await using t = await createTestServices();
      const conflicts = verdict !== 'none';
      const repo = await lab(t, { checks, conflicts });
      const { commit, work, publish, submit, review, drain, run } = repo;
      const start = await commit('start', { file: 'one\n' });
      await work('switch', '-qc', 'target');
      await commit('other', { file: 'two\n' });
      await publish('HEAD');
      await work('switch', '-qc', 'topic', start);
      await commit('approved', { wanted: 'wanted\n' });
      // The review starts before the target's change, so it shows "one" where
      // the target has "two".
      await work('merge', '-q', '--no-edit', 'target');
      await commit('settle', edit);
      const item = await submit(start);
      await review(item);
      if (!conflicts) {
        await parks(repo, item.id, /review did not show, in file\./);
        return;
      }
      const { entry, reviews } = await drain(item.id, { verdict });
      assert.equal(reviews, 1);
      const approved = verdict === 'APPROVED';
      assert.equal(entry.state, approved ? 'landed' : 'failed', entry.reason);
      const file = await run('show', 'main:file');
      assert.equal(`${file}\n`, approved ? edit.file : 'two\n');
    });
  }
}
