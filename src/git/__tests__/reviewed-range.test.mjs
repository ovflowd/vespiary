import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { fastForward } from '../fast-forward.mjs';
import { repository } from './merge-repo.mjs';

/** Approved work C on top of B, which nobody reviewed.
 * @param {import('#test/types.d.ts').TestServices} t - Scratch home */
async function fixture(t) {
  const repo = await repository(t.paths.home);
  const { run, base, moved, source } = repo;
  /** @param {string} parent - Checkout
   * @param {string[]} files - Added paths
   * @param {string[]} [parents] - Commit parents
   * @returns {Promise<string>} Commit named after its last file */
  async function commit(parent, files, parents = [parent]) {
    const blob = await run('hash-object', '-w', '/dev/null');
    await run('read-tree', parent);
    for (const file of files) {
      await run('update-index', '--add', '--cacheinfo', '100644', blob, file);
    }
    const tree = await run('write-tree');
    const links = parents.flatMap(sha => ['-p', sha]);
    return run('commit-tree', tree, ...links, '-m', String(files.at(-1)));
  }
  const b = await commit(base, ['b']);
  const c = await commit(b, ['c']);
  await run('branch', 'reviewed', c);
  let attempts = 0;
  /** @param {string} head - Candidate
   * @param {{expected?:string,method?:string,reviewed?:string,reviewedBase?:string,repaired?:boolean}} target - Method, target tip and reviewed range */
  async function land(head, { expected = moved, ...target }) {
    const cwd = join(t.paths.home, `landing-${attempts++}`);
    await mkdir(cwd);
    await run('branch', '-f', 'main', expected);
    await run('branch', '-f', 'candidate', head);
    try {
      return await fastForward(
        { cwd, env: { PATH: process.env.PATH ?? '', HOME: cwd } },
        {
          source,
          base: 'main',
          branch: 'candidate',
          head,
          expected,
          reviewed: c,
          reviewedBase: b,
          verify: false,
          ...target,
        },
        async () => {}
      );
    } catch (error) {
      const main = await run('rev-parse', 'main');
      assert.equal(main, expected, 'a refused candidate reached the target');
      throw error;
    }
  }
  return { ...repo, commit, land, b, c };
}

it('lands only the reviewed range with every history policy', async () => {
  await using t = await createTestServices();
  const { land, commit, base, moved, b, c } = await fixture(t);
  const target = await commit(b, ['d']);
  const parents = [target, c];
  const clean = await commit(moved, ['c']);
  const mixed = await commit(moved, ['b', 'c']);
  const below = await commit(moved, ['b']);
  const merged = await commit(target, ['c'], parents);
  const extra = await commit(target, ['x', 'c'], parents);
  const squash = { method: 'squash' };
  const rebase = { method: 'rebase' };
  const keep = { method: 'keep', expected: target };
  const direct = { method: 'direct', expected: b };
  const stacked = await commit(below, ['c']);
  const unlanded = await commit(moved, ['b', 'c'], [moved, c]);
  for (const [head, options, refusal] of /** @type {const} */ ([
    [clean, squash],
    [mixed, squash, /differs from the reviewed change/],
    [clean, rebase],
    [stacked, rebase, /commits outside the reviewed range/],
    [stacked, { ...rebase, repaired: true }, /outside the reviewed range/],
    [merged, keep],
    [extra, keep, /differs from the reviewed change/],
    [unlanded, { method: 'keep' }, /outside the reviewed range/],
    [c, direct],
    [c, { ...direct, expected: base }, /outside the reviewed range/],
  ])) {
    const landing = land(head, options);
    if (refusal) {
      await assert.rejects(landing, refusal);
    } else {
      const result = await landing;
      assert.equal(result?.confirmed, true, JSON.stringify(options));
    }
  }
});

it('accepts a verified repair that changes the approved patch', async () => {
  await using t = await createTestServices();
  const { land, commit, moved } = await fixture(t);
  const combined = await commit(moved, ['combined', 'c']);
  await assert.rejects(land(combined, {}), /differs from the reviewed/);
  const result = await land(combined, { repaired: true });
  assert.equal(result?.confirmed, true);
});

it('refuses every candidate without a proven range', async () => {
  await using t = await createTestServices();
  const { land, commit, moved, b, c } = await fixture(t);
  const target = await commit(b, ['d']);
  const single = await commit(moved, ['c']);
  const merged = await commit(target, ['c'], [target, c]);
  for (const [head, options] of /** @type {const} */ ([
    [single, { method: 'squash' }],
    [single, { method: 'squash', repaired: true }],
    [single, { method: 'rebase' }],
    [merged, { method: 'keep', expected: target }],
    [c, { method: 'direct', expected: b }],
  ])) {
    // A boundary the reviewed head does not contain proves nothing either.
    for (const reviewedBase of [undefined, moved]) {
      await assert.rejects(
        land(head, { ...options, reviewedBase }),
        /Cannot establish the reviewed range/
      );
    }
  }
});

it('refuses a rebase whose commits differ from the reviewed ones', async () => {
  await using t = await createTestServices();
  const { land, commit, run, moved, b, c } = await fixture(t);
  /** @param {string} parent - Checkout
   * @param {string} tree - Content
   * @param {string} name - Subject */
  const wrap = (parent, tree, name) =>
    run('commit-tree', `${tree}^{tree}`, '-p', parent, '-m', name);
  const last = await wrap(c, b, 'drop c');
  const reviewed = await commit(last, ['d']);
  const range = { method: 'rebase', reviewedBase: b, reviewed };
  /** @param {string[]} files - Content of the first replayed commit */
  async function replay(files) {
    const first = await commit(moved, files);
    const second = await wrap(first, moved, 'drop c');
    return commit(second, ['d']);
  }
  const clean = await replay(['c']);
  const hidden = await replay(['unapproved', 'c']);
  const trees = await run('rev-parse', `${clean}^{tree}`, `${hidden}^{tree}`);
  assert.equal(new Set(trees.split('\n')).size, 1, 'same net change');
  await assert.rejects(land(hidden, range), /differs from the reviewed commit/);
  const result = await land(clean, range);
  assert.equal(result?.confirmed, true);
});

it('accepts a union merge the target attributes ask for', async () => {
  await using t = await createTestServices();
  const { land, run, base } = await fixture(t);
  /** @param {string} text - File content */
  async function blob(text) {
    const file = join(t.paths.home, 'blob');
    await writeFile(file, text);
    return run('hash-object', '-w', file);
  }
  const attributes = await blob('log merge=union\n');
  /** @param {string} parent - Checkout
   * @param {string} text - Log content */
  async function log(parent, text) {
    await run('read-tree', '--empty');
    const content = await blob(text);
    for (const [path, sha] of [
      ['.gitattributes', attributes],
      ['log', content],
    ]) {
      await run('update-index', '--add', '--cacheinfo', '100644', sha, path);
    }
    const tree = await run('write-tree');
    return run('commit-tree', tree, '-p', parent, '-m', 'log');
  }
  const start = await log(base, 'x\nold\n');
  const expected = await log(start, 'x\ntarget\n');
  const reviewed = await log(start, 'x\nwork\n');
  await run('branch', 'union', reviewed);
  const head = await log(expected, 'x\ntarget\nwork\n');
  const range = { expected, reviewed, reviewedBase: start, method: 'squash' };
  const result = await land(head, range);
  assert.equal(result?.confirmed, true);
});
