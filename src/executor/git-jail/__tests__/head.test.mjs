import assert from 'node:assert/strict';
import {
  chmod,
  cp,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { jailJob } from '#executor/__tests__/fixtures/jail-home.mjs';
import { gitSigns, leftWork } from '#executor/__tests__/fixtures/left-work.mjs';
import { git } from '#test/executor.mjs';

import { useJail } from '../index.mjs';

/** @import { Work } from '#executor/__tests__/fixtures/left-work.mjs' */

const MAIN = 'ref: refs/heads/main\n';

/**
 * What the owner's HEAD and that of the repository in his say, and which branches
 * there are.
 *
 * @param {Work} work - What a job left
 * @returns {Promise<string[]>} Their text
 */
const ownersOf = async ({ common, other }) => {
  const heads = await Promise.all(
    [common, other].map(dir => readFile(join(dir, 'HEAD'), 'utf8'))
  );
  const names = await readdir(join(common, 'refs/heads'));
  return [...heads, ...names.toSorted()];
};

/** What a job can put into its Git folder, and where it leads from there. */
const LINKS = /** @type {const} */ ([
  ['.', '..'],
  ['.', '../modules/other'],
  ['HEAD', '../../HEAD'],
  ['HEAD', '../../modules/other/HEAD'],
  ['HEAD.lock', '../../HEAD'],
  ['HEAD.lock', '../../refs/heads/made'],
]);

for (const [name, target] of LINKS) {
  const what = name === '.' ? 'the Git folder of the checkout' : `its ${name}`;

  it(`changes no HEAD of the owner at a retry where ${what} leads to ${target}`, async t => {
    const work = await leftWork(t);
    if (!work) {
      return;
    }
    const gitDir = String(work.workspace.gitDir);
    await writeFile(join(gitDir, 'HEAD'), MAIN);
    await writeFile(join(work.other, 'HEAD'), MAIN);
    const before = await ownersOf(work);
    const path = join(gitDir, name);
    await rename(path, join(work.common, 'worktrees/aside')).catch(() => {});
    await symlink(target, path);
    await work.prepare().catch(() => {});
    const after = await ownersOf(work);
    assert.deepEqual(after, before);
  });
}

it('changes no HEAD of the owner if a link takes the place of the folder right before', async t => {
  const work = await leftWork(t);
  if (!work) {
    return;
  }
  const { home, paths } = work;
  const gitDir = String(work.workspace.gitDir);
  await writeFile(join(gitDir, 'HEAD'), MAIN);
  const before = await ownersOf(work);
  const bwrap = join(home, 'bwrap');
  await writeFile(
    bwrap,
    `#!/bin/sh
case "$*" in *HEAD.lock*) mv '${gitDir}' '${gitDir}-aside' && ln -s .. '${gitDir}' ;; esac
exec bwrap "$@"
`,
    { mode: 0o700 }
  );
  useJail(paths, bwrap);
  await assert.rejects(work.prepare(), /git symbolic-ref failed/);
  const after = await ownersOf(work);
  assert.deepEqual(after, before);
});

/**
 * What a job can leave for whoever runs Git in its checkout.
 *
 * @type {Record<string, (work: Work, program: string) => Promise<void>>}
 */
const TRAPS = {
  'settings of its own for the repository': async (work, program) => {
    const gitDir = String(work.workspace.gitDir);
    const own = join(gitDir, 'own');
    await mkdir(join(own, 'objects/info'), { recursive: true });
    for (const name of ['refs', 'packed-refs', 'HEAD']) {
      await cp(join(work.common, name), join(own, name), { recursive: true });
    }
    await writeFile(
      join(own, 'objects/info/alternates'),
      `${work.common}/objects\n`
    );
    git(own, ['config', '-f', 'config', 'core.fsmonitor', program]);
    git(own, ['config', '-f', 'config', 'core.hooksPath', work.workspace.root]);
    await writeFile(join(gitDir, 'commondir'), 'own\n');
  },
  'a repository in the checkout': async (work, program) => {
    const inner = join(work.workspace.root, 'inner');
    await mkdir(inner);
    git(inner, ['init', '-q']);
    git(inner, ['commit', '-q', '--allow-empty', '-m', 'inner']);
    git(inner, ['config', 'core.fsmonitor', program]);
  },
};

for (const [what, leave] of Object.entries(TRAPS)) {
  it(`goes on on the branch of the job at a retry, and runs nothing of ${what}`, async t => {
    const work = await leftWork(t);
    if (!work) {
      return;
    }
    const { common, workspace } = work;
    const { root, gitDir, branch } = workspace;
    const signing = await gitSigns(work);
    const program = join(root, 'reference-transaction');
    await writeFile(program, `#!/bin/sh\necho ran >>'${root}/ran'\n`);
    await chmod(program, 0o770);
    await leave(work, program);
    await writeFile(join(String(gitDir), 'HEAD'), MAIN);
    const main = git(common, ['rev-parse', 'main']);
    const { error } = await work.finalize(signing);
    assert.doesNotMatch(String(error), /`|\b(?:git|rm)\b/);
    const again = await work.prepare();
    assert.equal(again.branch, branch);
    const retried = await work.finalize(signing);
    assert.equal(retried.error, null);
    // The checkout can name another commit, but the work is on the branch.
    assert.equal(git(common, ['show', `${branch}:file`]), 'work');
    assert.equal(git(common, ['rev-parse', 'main']), main);
    const names = await readdir(root);
    assert.ok(names.includes('file') && !names.includes('ran'));
  });
}

it('starts a job again that left a lock on its HEAD', async t => {
  const work = await leftWork(t);
  if (!work) {
    return;
  }
  const { root, gitDir, branch } = work.workspace;
  await writeFile(join(String(gitDir), 'HEAD'), MAIN);
  await writeFile(join(String(gitDir), 'HEAD.lock'), '');
  await work.prepare();
  assert.equal(git(root, ['branch', '--show-current']), branch);
});

it('leaves a job that is started again on a branch that takes its work', async t => {
  const work = await leftWork(t);
  if (!work) {
    return;
  }
  const { root } = work.workspace;
  git(root, ['switch', '-qc', 'vespiary/topic']);
  git(root, ['commit', '-q', '--allow-empty', '-m', 'of the job']);
  await work.prepare();
  assert.equal(git(root, ['branch', '--show-current']), 'vespiary/topic');
});

it('starts a fix again that left its checkout on another branch', async t => {
  const work = await leftWork(t);
  if (!work) {
    return;
  }
  const { manager, project } = work;
  const metadata = { fixOf: 'j_work', fixBranch: 'vespiary/j_work' };
  const fix = await manager.prepare(jailJob('j_fix', { metadata }), project);
  await writeFile(join(String(fix.gitDir), 'HEAD'), MAIN);
  const again = jailJob('j_fix', { metadata, branch: fix.branch });
  await manager.prepare(again, project);
  assert.equal(git(fix.root, ['branch', '--show-current']), fix.branch);
});

for (const [what, text] of /** @type {const} */ ([
  ['is gone', null],
  ['is a name for the branch of the owner', MAIN],
])) {
  it(`says at a retry that the job cannot go on if its branch ${what}`, async t => {
    const work = await leftWork(t);
    if (!work) {
      return;
    }
    const { common, workspace } = work;
    const { gitDir, branch } = workspace;
    await writeFile(join(String(gitDir), 'HEAD'), MAIN);
    const file = join(common, 'refs/heads', String(branch));
    await rm(file);
    if (text) {
      await writeFile(file, text);
    }
    const main = git(common, ['rev-parse', 'main']);
    const again = /leads to another one\. Queue the job again as a new one$/;
    await assert.rejects(work.prepare(), again);
    await assert.rejects(work.prepare(), again);
    assert.equal(git(common, ['rev-parse', 'main']), main);
  });
}
