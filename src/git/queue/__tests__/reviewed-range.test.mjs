import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { fastForward } from '../fast-forward.mjs';
import { repository } from './merge-repo.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Candidate } from '../reviewed-range.mjs' */

/** Approved work C on top of B, which nobody reviewed.
 * @param {TestServices} t - Scratch home
 * @returns {Promise<{ commit: (parent: string, files: string[], parents?: string[]) => Promise<string>; land: (head: string, { expected, ...target }: { expected?: string; method?: string; reviewed?: string; reviewedBase?: string; repaired?: string[]; parts?: Candidate[]; }) => Promise<{ status: string; refused: boolean; confirmed: boolean; } | null>; b: string; c: string; source: string; run: (...args: string[]) => Promise<string>; head: string; base: string; moved: string; }>}
 */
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
   * @param {{expected?:string,method?:string,reviewed?:string,reviewedBase?:string,repaired?:string[],parts?:Candidate[]}} target - Method, target tip and reviewed range
   * @returns {Promise<{ status: string; refused: boolean; confirmed: boolean; } | null>}
   */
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
  const repaired = { method: 'rebase', repaired: ['b'] };
  const keep = { method: 'keep', expected: target };
  const direct = { method: 'direct', expected: b };
  const stacked = await commit(below, ['c']);
  const unlanded = await commit(moved, ['b', 'c'], [moved, c]);
  for (const [head, options, refusal] of /** @type {const} */ ([
    [clean, squash],
    [mixed, squash, /differs from the reviewed change/],
    [clean, rebase],
    [stacked, rebase, /commits outside the reviewed range/],
    [stacked, repaired, /outside the reviewed range/],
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

it('accepts a changed patch only in files that had another review', async () => {
  await using t = await createTestServices();
  const { land, commit, moved } = await fixture(t);
  const combined = await commit(moved, ['combined', 'c']);
  for (const repaired of [undefined, [], ['c']]) {
    await assert.rejects(
      land(combined, { repaired }),
      /differs from the reviewed change in combined\./
    );
  }
  const result = await land(combined, { repaired: ['combined'] });
  assert.equal(result?.confirmed, true);
});

it('refuses every candidate without a proven range', async () => {
  await using t = await createTestServices();
  const { land, commit, moved, b, c } = await fixture(t);
  const target = await commit(b, ['d']);
  const single = await commit(moved, ['c']);
  const merged = await commit(target, ['c'], [target, c]);
  const repaired = { method: 'squash', repaired: ['c'] };
  for (const [head, options] of /** @type {const} */ ([
    [single, { method: 'squash' }],
    [single, repaired],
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
   * @param {string} name - Subject
   * @returns {Promise<string>}
   */
  const wrap = (parent, tree, name) =>
    run('commit-tree', `${tree}^{tree}`, '-p', parent, '-m', name);
  const last = await wrap(c, b, 'drop c');
  const reviewed = await commit(last, ['d']);
  const range = { method: 'rebase', reviewedBase: b, reviewed };
  /**
   * @param {string[]} files - Content of the first replayed commit
   * @returns {Promise<string>}
   */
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

it('refuses a rebase that leaves out a reviewed commit', async () => {
  await using t = await createTestServices();
  const { land, commit, run, moved, b, c } = await fixture(t);
  const reviewed = await commit(c, ['d']);
  await run('branch', '-f', 'reviewed', reviewed);
  const range = { method: 'rebase', reviewedBase: b, reviewed };
  const partial = await commit(moved, ['c']);
  await assert.rejects(land(partial, range), /omits a reviewed commit/);
  // The target may already have the change that is missing.
  const expected = await commit(moved, ['d']);
  const rest = await commit(expected, ['c']);
  const result = await land(rest, { ...range, expected });
  assert.equal(result?.confirmed, true);
});

it('accepts a rebase without a commit that the target contains', async () => {
  await using t = await createTestServices();
  const { land, commit, run, moved, b, c } = await fixture(t);
  const reviewed = await commit(b, ['d'], [c]);
  await run('branch', '-f', 'reviewed', reviewed);
  const range = { method: 'rebase', reviewedBase: b, reviewed };
  // The target took c and dropped it later, like the next reviewed commit.
  const merged = await commit(moved, ['b', 'c'], [moved, c]);
  const expected = await commit(moved, ['b'], [merged]);
  const head = await commit(expected, ['d']);
  const result = await land(head, { ...range, expected });
  assert.equal(result?.confirmed, true);
});

it('refuses a rebase that leaves out commits which cancel each other', async () => {
  await using t = await createTestServices();
  const { land, commit, run, moved, b, c } = await fixture(t);
  const added = await commit(c, ['notes']);
  const dropped = await run(
    'commit-tree',
    `${c}^{tree}`,
    '-p',
    added,
    '-m',
    'drop'
  );
  const reviewed = await commit(dropped, ['d']);
  await run('branch', '-f', 'reviewed', reviewed);
  const range = { method: 'rebase', reviewedBase: b, reviewed };
  const first = await commit(moved, ['c']);
  const short = await commit(first, ['d']);
  await assert.rejects(land(short, range), /omits a reviewed commit/);
});

it('checks every part of a push against its own approval', async () => {
  await using t = await createTestServices();
  const { land, commit, run, base, moved, b, c } = await fixture(t);
  const other = await commit(base, ['z']);
  await run('branch', 'other', other);
  const first = await commit(moved, ['c']);
  const second = await commit(first, ['z']);
  const c1 = { expected: moved, head: first, reviewed: c, reviewedBase: b };
  const z1 = {
    expected: first,
    head: second,
    reviewed: other,
    reviewedBase: base,
  };
  const mixed = await commit(first, ['z', 'unapproved']);
  const empty = await run(
    'commit-tree',
    `${first}^{tree}`,
    '-p',
    first,
    '-m',
    'z'
  );
  for (const method of ['squash', 'rebase']) {
    for (const [head, parts, refusal] of /** @type {const} */ ([
      [first, [c1, { ...z1, head: first }], /already landed/],
      [first, [c1, z1], /do not add up/],
      [second, [c1], /do not add up/],
      [second, [z1, c1], /do not follow/],
      [mixed, [c1, { ...z1, head: mixed }], /differs|outside the reviewed/],
      [empty, [c1, { ...z1, head: empty }], /differs/],
    ])) {
      const list = parts.map(part => ({ ...part, method }));
      await assert.rejects(land(head, { parts: list }), refusal);
    }
    const parts = [c1, z1].map(part => ({ ...part, method }));
    const result = await land(second, { parts });
    assert.equal(result?.confirmed, true);
  }
});

it('refuses a batch with a change the target reverted', async () => {
  await using t = await createTestServices();
  const { land, commit, run, base } = await fixture(t);
  // The target took x from the first branch and reverted it. Git's own merge
  // base would now start above x.
  const prefix = await commit(base, ['x']);
  const one = await commit(prefix, ['y']);
  const two = await commit(base, ['z']);
  await run('branch', 'one', one);
  await run('branch', 'two', two);
  const empty = await run('rev-parse', `${base}^{tree}`);
  const expected = await run(
    'commit-tree',
    empty,
    '-p',
    prefix,
    '-m',
    'revert x'
  );
  /**
   * @param {string[]} files - What the first member adds
   * @returns {Promise<{ status: string; refused: boolean; confirmed: boolean; } | null>}
   */
  async function batch(files) {
    const first = await commit(expected, files);
    const second = await commit(first, ['z']);
    const range = { reviewedBase: base, method: 'squash' };
    const parts = [
      { ...range, expected, head: first, reviewed: one },
      { ...range, expected: first, head: second, reviewed: two },
    ];
    return land(second, { expected, parts });
  }
  // The review showed x, but the target no longer has it and took it back
  // after the work was built on it.
  for (const files of [['y'], ['x', 'y']]) {
    await assert.rejects(
      batch(files),
      /differs from the reviewed change in x\./
    );
  }
});

it('accepts a union merge the target attributes ask for', async () => {
  await using t = await createTestServices();
  const { land, run, base } = await fixture(t);
  /**
   * @param {string} text - File content
   * @returns {Promise<string>}
   */
  async function blob(text) {
    const file = join(t.paths.home, 'blob');
    await writeFile(file, text);
    return run('hash-object', '-w', file);
  }
  const attributes = await blob('log merge=union\n');
  /** @param {string} parent - Checkout
   * @param {string} text - Log content
   * @returns {Promise<string>}
   */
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
