import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { git } from '#test/executor.mjs';
import { createTestServices } from '#test/services.mjs';

import { installCommand } from '../install-command.mjs';

it("names how the project's packages are installed", async () => {
  await using t = await createTestServices();
  const project = /** @type {const} */ ({
    name: 'web',
    sourceKind: 'git',
    defaultBranch: 'main',
  });
  const missing = await installCommand(t, project);
  assert.equal(missing, null, 'without a clone');
  const repo = t.paths.repo('web');
  await mkdir(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'work']);
  /** @param {string} file - Added to the target
   * @returns {Promise<string[] | null>} What the project page offers now */
  const add = async file => {
    await writeFile(join(repo, file), '{}');
    git(repo, ['add', file]);
    git(repo, ['commit', '-qm', file]);
    git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    return installCommand(t, project);
  };
  for (const [file, command] of /** @type {const} */ ([
    ['README.md', null],
    ['package.json', ['npm', 'install']],
    ['yarn.lock', ['yarn', 'install']],
    ['package-lock.json', ['npm', 'ci']],
  ])) {
    const found = await add(file);
    assert.deepEqual(found, command, file);
  }
  const folder = await installCommand(t, { ...project, sourceKind: 'path' });
  assert.equal(folder, null);
});
