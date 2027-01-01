import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { it } from 'node:test';

import { lstatOrNull } from '#core/fs.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';
import { tempDirectory } from '#test/temp.mjs';

import {
  clearInstructions,
  trustedInstructions,
} from '../review-instructions.mjs';

/** @import { Workspace } from '../types.d.ts' */

/**
 * @param {string} root - Where the files go
 * @param {string[]} paths - Files to write below it
 */
const write = async (root, paths) => {
  for (const path of paths) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), 'x');
  }
};

/**
 * @param {string} root - A folder
 * @param {string[]} paths - Paths below it
 * @returns {Promise<string[]>} Those that are there, links included
 */
const present = async (root, paths) => {
  const found = [];
  for (const path of paths) {
    const stat = await lstatOrNull(join(root, path));
    found.push(...(stat ? [path] : []));
  }

  return found;
};

it('leaves Git no repository to find from the working folder', async () => {
  await using dir = await tempDirectory('vespiary-export-');
  const gone = ['.git/config', 'HEAD', 'pkg/.git', 'pkg/HEAD'];
  // A tool that builds in a clone of its own still finds it.
  const kept = ['pkg/dep/.git/config', 'other/HEAD', 'pkg/refs/x'];
  await write(dir.path, [...gone, ...kept]);
  await clearInstructions(dir.path, join(dir.path, 'pkg'));
  const left = await present(dir.path, [...gone, ...kept]);
  assert.deepEqual(left, kept);
});

it('removes the files that hide others from search tools', async () => {
  await using dir = await tempDirectory('vespiary-export-');
  const gone = ['.ignore', 'sub/.rgignore'];
  await write(dir.path, gone);
  await clearInstructions(dir.path, dir.path);
  const left = await present(dir.path, gone);
  assert.deepEqual(left, []);
});

it('removes a link in place of a folder that holds instructions', async () => {
  await using dir = await tempDirectory('vespiary-export-');
  const kept = ['gh/mcp.json', 'sub/.github/workflows/ci.yml'];
  await write(dir.path, [...kept, 'sub/.github/hooks/h.json']);
  const links = ['.GitHub', '.vscode', 'sub/deep/.github'];
  await mkdir(join(dir.path, 'sub/deep'));
  for (const link of links) {
    await symlink(join(dir.path, 'gh'), join(dir.path, link));
  }
  await clearInstructions(dir.path, dir.path);
  const left = await present(dir.path, [
    ...kept,
    ...links,
    'sub/.github/hooks',
  ]);
  assert.deepEqual(left, kept);
});

it('removes instructions from packages and from folders closed to changes', async () => {
  await using dir = await tempDirectory('vespiary-export-');
  const gone = ['node_modules/a/AGENTS.md', 'mod/b/.claude/settings.json'];
  const kept = ['node_modules/a/index.js', 'mod/b/main.go'];
  await write(dir.path, [...gone, ...kept]);
  for (const closed of ['mod/b/.claude', 'mod/b']) {
    await chmod(join(dir.path, closed), 0o555);
  }
  await clearInstructions(dir.path, dir.path);
  const left = await present(dir.path, [...gone, ...kept]);
  assert.deepEqual(left, kept);
});

it('finds instructions in a folder whose name is not UTF-8', async () => {
  await using dir = await tempDirectory('vespiary-export-');
  const folder = Buffer.from(`${dir.path}/caf\xe9`, 'latin1');
  await mkdir(folder);
  for (const name of ['AGENTS.md', 'index.js']) {
    await writeFile(Buffer.concat([folder, Buffer.from(`/${name}`)]), 'x');
  }
  await clearInstructions(dir.path, dir.path);
  const left = await readdir(folder);
  assert.deepEqual(left, ['index.js']);
});

it('trusts the texts of the default branch, and nothing where no name is set', async t => {
  const source = await createSourceRepo();
  t.after(() => rm(source, { recursive: true }));
  const texts = [
    '.claude/skills/a/run.sh',
    '.github/instructions/a.instructions.md',
    'AGENTS.md',
  ];
  await write(source, [
    ...texts,
    '.claude/settings.json',
    '.codex/rules/default.rules',
    '.github/hooks/h.json',
    '.mcp.json',
    '.opencode/plugins/p.js',
    'docs/agents.md',
  ]);
  git(source, ['add', '-A', '-f']);
  git(source, ['commit', '-qm', 'files']);
  const workspace = /** @type {Workspace} */ (
    /** @type {unknown} */ ({
      commonDir: join(source, '.git'),
      baseCommit: git(source, ['rev-parse', 'HEAD']),
      remote: false,
    })
  );
  const env = { PATH: process.env.PATH ?? '' };
  const found = await trustedInstructions(
    workspace,
    { defaultBranch: 'main' },
    env
  );
  assert.deepEqual(
    found.map(({ path }) => path),
    texts
  );
  const fetched = await trustedInstructions(
    { ...workspace, remote: true, defaultTip: workspace.baseCommit },
    { defaultBranch: 'main' },
    env
  );
  assert.deepEqual(fetched, found);

  git(source, ['update-ref', 'refs/heads/mine', 'HEAD']);
  for (const name of ['HEAD', 'main']) {
    git(source, [
      'symbolic-ref',
      `refs/remotes/origin/${name}`,
      'refs/heads/mine',
    ]);
  }
  git(source, ['update-ref', 'refs/heads/gone/work', 'HEAD']);
  for (const { remote, defaultBranch } of [
    { remote: false, defaultBranch: null },
    { remote: false, defaultBranch: 'gone' },
    { remote: true, defaultBranch: null },
    { remote: true, defaultBranch: 'main' },
  ]) {
    const none = await trustedInstructions(
      { ...workspace, remote },
      { defaultBranch },
      env
    );
    assert.deepEqual(none, []);
  }
});

it('trusts the last pull of a project on a file server, whatever its branch says', async t => {
  const source = await createSourceRepo();
  t.after(() => rm(source, { recursive: true }));
  await writeFile(join(source, 'AGENTS.md'), 'ours');
  git(source, ['add', '-A']);
  git(source, ['commit', '-qm', 'Snapshot']);
  const snapshot = git(source, ['rev-parse', 'HEAD']);
  const trusted = git(source, ['rev-parse', 'HEAD:AGENTS.md']);
  await writeFile(join(source, 'AGENTS.md'), 'theirs');
  git(source, ['commit', '-qam', 'work']);
  const workspace = /** @type {Workspace} */ (
    /** @type {unknown} */ ({
      commonDir: join(source, '.git'),
      baseCommit: git(source, ['rev-parse', 'HEAD']),
      remote: false,
    })
  );
  const found = await trustedInstructions(
    workspace,
    { defaultBranch: null, snapshot },
    { PATH: process.env.PATH ?? '' }
  );
  assert.deepEqual(
    found.map(({ id }) => id),
    [trusted]
  );
});
