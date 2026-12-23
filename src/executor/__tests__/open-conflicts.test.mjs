import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { it } from 'node:test';

import { createSourceRepo, git } from '#test/executor.mjs';

import { openConflicts } from '../conflict-hunks.mjs';
import { git as run, gitEnv } from '../git.mjs';

/** @typedef {Record<string,string|Buffer|null>} Files - Content by path, null to delete */

const log = '# Changelog\n\n- First.\n';
const wrapped = '- An entry that\n  takes two lines.\n';
/** @type {Record<string,{base:Files,target:Files,work:Files,open:string[]}>} */
const cases = {
  'different files': {
    base: { a: 'a\n' },
    target: { b: 'b\n' },
    work: { c: 'c\n' },
    open: [],
  },
  'entries added to one list': {
    base: { 'CHANGELOG.md': log },
    target: { 'CHANGELOG.md': `${log}- Main.\n` },
    work: { 'CHANGELOG.md': `${log}- Job.\n- More.\n` },
    open: [],
  },
  'one list entry changed twice': {
    base: { 'CHANGELOG.md': log },
    target: { 'CHANGELOG.md': log.replace('First', 'Main') },
    work: { 'CHANGELOG.md': log.replace('First', 'Job') },
    open: ['CHANGELOG.md'],
  },
  // The merge queue asks for help with these too.
  'list entries of several lines': {
    base: { 'CHANGELOG.md': log },
    target: { 'CHANGELOG.md': `${log}${wrapped}` },
    work: { 'CHANGELOG.md': `${log}${wrapped.replace('two', '2')}` },
    open: ['CHANGELOG.md'],
  },
  'a list and code': {
    base: { 'CHANGELOG.md': log, 'src/a.mjs': 'one\n' },
    target: { 'CHANGELOG.md': `${log}- Main.\n`, 'src/a.mjs': 'two\n' },
    work: { 'CHANGELOG.md': `${log}- Job.\n`, 'src/a.mjs': 'three\n' },
    open: ['src/a.mjs'],
  },
  'a deleted list': {
    base: { 'CHANGELOG.md': log },
    target: { 'CHANGELOG.md': null },
    work: { 'CHANGELOG.md': `${log}- Job.\n` },
    open: ['CHANGELOG.md'],
  },
  'a binary file': {
    base: { image: Buffer.from([0, 1]) },
    target: { image: Buffer.from([0, 2]) },
    work: { image: Buffer.from([0, 3]) },
    open: ['image'],
  },
  // More than Git's output may hold.
  'a large file': {
    base: { video: Buffer.alloc(17e6, 1) },
    target: { video: Buffer.alloc(17e6, 2) },
    work: { video: Buffer.alloc(17e6, 3) },
    open: ['video'],
  },
};

for (const [name, { base, target, work, open }] of Object.entries(cases)) {
  it(`finds what is left to resolve in ${name}`, async t => {
    const cwd = await createSourceRepo();
    t.after(() => rm(cwd, { recursive: true, force: true }));
    /** @param {Files} files - Changes to commit */
    const commit = async files => {
      for (const [path, content] of Object.entries(files)) {
        const file = join(cwd, path);
        await mkdir(dirname(file), { recursive: true });
        await (content === null ? rm(file) : writeFile(file, content));
      }
      git(cwd, ['add', '-A']);
      git(cwd, ['commit', '-qm', 'edit']);
      return git(cwd, ['rev-parse', 'HEAD']);
    };
    const start = await commit(base);
    const main = await commit(target);
    git(cwd, ['checkout', '-q', '--detach', start]);
    const head = await commit(work);
    const options = { cwd, env: gitEnv(process.env) };
    const found = await openConflicts(args => run(args, options), main, head);
    assert.deepEqual(found, open);
    assert.equal(git(cwd, ['status', '--porcelain']), '');
  });
}

it('reports directory renames that disagree, for which Git may name no file', async () => {
  const tree = 'a'.repeat(40);
  const { MergeConflictError } = await import('../git.mjs');
  const found = await openConflicts(
    async () => {
      throw new MergeConflictError(tree);
    },
    'main',
    'work'
  );
  assert.deepEqual(found, ['renamed directories']);
  await assert.rejects(
    openConflicts(
      async () => {
        throw new Error('disk full');
      },
      'main',
      'work'
    ),
    /disk full/
  );
});
