import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { control } from '../control.mjs';
import { lanes } from '../merge.mjs';
import { processProject } from '../processor.mjs';
import { assertCandidate } from '../reviewed-range.mjs';
import { readLane, saveLane } from '../state.mjs';
import { lab } from './queue-lab.mjs';

/** @import { GitOptions } from '#executor/types.d.ts' */
/** @import {Lab} from './queue-lab.mjs' */

const checks = [['npm', 'test']];
/** Merge methods, and whether another review may cover a difference.
 * @type {{mergeMethod:string,conflicts:boolean}[]} */
const policies = [
  { mergeMethod: 'squash', conflicts: true },
  { mergeMethod: 'squash', conflicts: false },
  { mergeMethod: 'keep', conflicts: true },
  { mergeMethod: 'keep', conflicts: false },
  { mergeMethod: 'rebase', conflicts: true },
  { mergeMethod: 'rebase', conflicts: false },
];
const differs = /differs from the reviewed change in \S/;

/** @param {Lab} repo - Checkout
 * @returns {GitOptions} Git access of a leader */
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

/** The queue stops without a review, and the target stays as it is.
 * @param {Lab} repo - Fixture
 * @param {string} id - Queue entry */
async function parks({ run, drain }, id) {
  const before = await run('rev-parse', 'main');
  const { entry, reviews } = await drain(id, { verdict: 'APPROVED' });
  assert.equal(entry.state, 'failed', entry.reason);
  assert.match(String(entry.reason), differs);
  assert.equal(reviews, 0);
  const after = await run('rev-parse', 'main');
  assert.equal(after, before);
}

/** The exact result lands, but only once a review of its own approves it.
 * @param {Lab} repo - Fixture
 * @param {string} id - Queue entry */
async function landsAfterReview({ ctx, run, drain }, id) {
  const before = await run('rev-parse', 'main');
  const first = await drain(id, { verdict: 'BLOCKER' });
  assert.equal(first.reviews, 1, first.entry.reason);
  assert.equal(first.entry.state, 'failed');
  assert.match(String(first.entry.reason), /review rejected the result in \S/);
  const after = await run('rev-parse', 'main');
  assert.equal(after, before);
  await control(ctx, { action: 'retry', id }, 'owner', true);
  const second = await drain(id, { verdict: 'APPROVED' });
  assert.equal(second.reviews, 1);
  assert.equal(second.entry.state, 'landed', second.entry.reason);
}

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
  async 'a first part that landed as a squash and came back with a merge'({
    commit,
    work,
  }) {
    const start = await commit('start', { document: 'important\n' });
    await work('switch', '-qc', 'topic');
    await commit('first part', { feature: 'feature\n' });
    await work('switch', '-qc', 'target', start);
    await work('merge', '-q', '--squash', 'topic');
    await commit('landed', {});
    await work('switch', '-q', 'topic');
    await work('merge', '-q', '--no-edit', 'target');
    const head = await commit('next', { next: 'next\n' });
    await work('switch', '-q', 'target');
    await work('rm', '-q', 'feature');
    await commit('remove feature', {});
    return { start, head, kept: ['document'] };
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
};

/** The work holds these files only because it merged the target. */
const foreign = new Set(['a renamed file', 'a file mode and binary content']);

/** A rebase needs a history without merges. */
const linear = new Set([
  'a deletion the work took by fast-forward',
  'half of a first part that landed',
]);

for (const { mergeMethod, conflicts } of policies) {
  for (const [name, build] of Object.entries(revertedMerges)) {
    if (mergeMethod === 'rebase' && !linear.has(name)) {
      continue;
    }
    it(`never undoes a revert of ${name} unseen (${mergeMethod}, conflicts ${conflicts})`, async () => {
      await using t = await createTestServices();
      const repo = await lab(t, { mergeMethod, conflicts, checks });
      const { work, publish, submit, review, run, drain } = repo;
      const { start, head, kept } = await build(repo);
      const expected = await work('rev-parse', 'HEAD');
      await work('switch', '-q', 'topic');
      const item = await submit(start);
      assert.equal(item.head, head);
      await review(item);
      await publish(expected);
      const plain = await work(
        'merge-tree',
        '--write-tree',
        `--merge-base=${start}`,
        expected,
        head
      );
      for (const tree of [plain, `${head}^{tree}`]) {
        const target = { expected, tree, reviewed: head, reviewedBase: start };
        await assert.rejects(
          offer(repo, { ...target, mergeMethod: 'squash' }),
          differs
        );
      }
      if (foreign.has(name)) {
        const { entry, reviews } = await drain(item.id);
        assert.equal(entry.state, 'landed', entry.reason);
        assert.equal(reviews, 0);
      } else {
        await (conflicts
          ? landsAfterReview(repo, item.id)
          : parks(repo, item.id));
      }
      const files = await run('ls-tree', '--name-only', 'main');
      for (const path of kept) {
        assert.ok(files.split('\n').includes(path), `lost ${path}`);
      }
    });
  }
}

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

for (const landed of ['fast-forward', 'merge']) {
  it(`asks before landing reverted work again (${landed})`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, { checks, conflicts: false });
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
    await parks(repo, item.id);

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
  const repo = await lab(t, { checks, conflicts: false });
  const { work, publish, submit, review, drain, run } = repo;
  const { start } = await revertedMerges['a restored document'](repo);
  await publish('HEAD');
  await work('switch', '-q', 'topic');
  const item = await submit(start);
  await review(item);
  await parks(repo, item.id);
  const target = await run('rev-parse', 'main');
  await work('switch', '-qf', 'topic');
  await work('merge', '-q', '--no-edit', 'target');
  const fix = await submit(target, item.id);
  await review(fix);
  const { entry } = await drain(fix.id);
  assert.equal(entry.state, 'landed', entry.reason);
  const files = await run('ls-tree', '--name-only', 'main');
  assert.deepEqual(files.split('\n'), ['document', 'next']);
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
  const refused = await drain(item.id);
  assert.equal(refused.entry.state, 'failed');
  await processProject(ctx, p);
  const [current] = await lanes(ctx);
  assert.equal(current.entries[0].unchanged, false);
  await control(ctx, { action: 'retry', id: item.id }, 'owner', true);
  const { entry, reviews } = await drain(item.id);
  assert.equal(entry.state, 'landed', entry.reason);
  assert.equal(reviews, 0);
  const files = await run('ls-tree', '--name-only', 'main');
  assert.deepEqual(files.split('\n'), ['file', 'wanted']);
});

/** What the target did after the review started, and what the work made of it
 * after it took that. The review shows neither.
 * @type {Record<string,[string,string,string]>} */
const unseen = {
  'drops a line': ['one\n', 'two\n', 'one\n'],
  'rewrites a line': ['one\n', 'two\n', 'three\n'],
  'moves a line': ['a\nb\n', 'new\na\nb\n', 'a\nb\nnew\n'],
  'moves a repeated line': ['a\nb\n', 'a\na\nb\n', 'a\nb\na\n'],
  'drops braces': ['a\n', '{\na\n}\n', 'a\nextra\n'],
  'restores the order': ['a\nb\nc\n', 'b\nc\na\n', 'a\nb\nc\n'],
  'restores a final newline': ['a\n', 'a', 'a\n'],
  'changes spaces': ['a\n', '  a\n', 'a\n'],
};

for (const { mergeMethod, conflicts } of policies.filter(
  policy => policy.conflicts || policy.mergeMethod === 'squash'
)) {
  for (const [name, [before, changed, after]] of Object.entries(unseen)) {
    it(`reviews work again that ${name} of the target unseen (${mergeMethod}, conflicts ${conflicts})`, async () => {
      await using t = await createTestServices();
      const repo = await lab(t, { checks, conflicts, mergeMethod });
      const { commit, publish, submit, review } = repo;
      const start = await commit('start', { file: before });
      await commit('other', { file: changed });
      await publish('HEAD');
      await commit('approved', { file: after, wanted: 'wanted\n' });
      const item = await submit(start);
      await review(item);
      await (conflicts
        ? landsAfterReview(repo, item.id)
        : parks(repo, item.id));
      const file = await repo.work(
        'show',
        `${conflicts ? item.head : 'origin/main'}:file`
      );
      const landed = await repo.run('show', 'main:file');
      assert.equal(landed, file.trim());
    });
  }
}
