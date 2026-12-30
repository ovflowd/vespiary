import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

it('points a checkout back before its repository is removed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vespiary-history-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'tree');
  const gitDir = join(dir, 'own');
  const history = join(dir, 'history');
  await mkdir(root);
  await writeFile(join(root, '.git'), `gitdir: ${history}\n`);
  /** @type {string[]} */
  const seen = [];
  t.mock.module('../remove-tree.mjs', {
    namedExports: {
      removeTree: async () => {
        const pointer = await readFile(join(root, '.git'), 'utf8');
        seen.push(pointer);
      },
    },
  });
  const { removeHistory } = await import('../review-history.mjs');

  await removeHistory(
    dir,
    /** @type {any} */ ({ root, gitDir, history, baseCommit: '' })
  );

  assert.equal(seen[0], `gitdir: ${gitDir}\n`);
});
