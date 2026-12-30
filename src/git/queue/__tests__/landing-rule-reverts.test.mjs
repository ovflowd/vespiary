import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import {
  checks,
  policies,
  differs,
  offer,
  parks,
  landsAfterReview,
} from './landing-rule-lab.mjs';
import { lab } from './queue-lab.mjs';

/** @import { Lab } from './queue-lab.mjs' */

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
