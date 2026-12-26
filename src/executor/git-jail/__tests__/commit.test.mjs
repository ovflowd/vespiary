import assert from 'node:assert/strict';
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { describe, it } from 'node:test';

import { gitSigns, leftWork } from '#executor/__tests__/fixtures/left-work.mjs';
import { git } from '#test/executor.mjs';

import { useJail } from '../index.mjs';

/** @import { GitConfigPair } from '#executor/types.d.ts' */
/** @import { Work } from '#executor/__tests__/fixtures/left-work.mjs' */

/** Signs with a key that is not there. Git writes the message before that. */
const NO_KEY = /** @type {GitConfigPair[]} */ ([
  ['commit.gpgSign', 'true'],
  ['gpg.format', 'ssh'],
  ['user.signingKey', '/usr/no-such-key'],
]);

/** What the daemon tells Git about who signs. */
const SIGNERS = {
  Git: gitSigns,
  /**
   * @param {Work} work - What a job left
   * @returns {Promise<GitConfigPair[]>}
   */
  Vespiary: async ({ home }) => {
    // Stands in for the signing helper.
    const program = join(home, 'sign');
    await writeFile(
      program,
      `#!/bin/sh
for file; do :; done
printf -- '-----BEGIN SSH SIGNATURE-----\\nmade-up\\n-----END SSH SIGNATURE-----\\n' >"$file.sig"
exit
VESPIARY_SIGNER_SOCKET='${home}/none.sock' exec true
`,
      { mode: 0o700 }
    );
    return /** @type {GitConfigPair[]} */ ([
      ['commit.gpgSign', 'true'],
      ['gpg.format', 'ssh'],
      ['gpg.ssh.program', program],
      ['user.signingKey', 'key::ssh-ed25519 AAAA made-up'],
    ]);
  },
};

/** The modes of the folder of all branches: as Git makes it, or as an owner
 * can open it. */
const MODES = { closed: 0o755, shared: 0o2775 };

/**
 * What the HEAD of a checkout names, or what a job did there, and why its work
 * does not go there, if so.
 *
 * @type {[string, keyof typeof MODES, string[] | string, RegExp | null][]}
 */
const PLACES = [
  ['its own branch', 'closed', [], null],
  ['its own branch', 'shared', [], null],
  ['no branch', 'closed', ['switch', '-q', '--detach'], null],
  ['no branch', 'shared', ['switch', '-q', '--detach'], null],
  ['a new branch', 'shared', ['switch', '-qc', 'topic'], null],
  ['its own branch with a new name', 'shared', ['branch', '-m', 'new'], null],
  ['a branch that nobody has', 'shared', 'refs/heads/free', null],
  [
    'a branch that nobody has',
    'closed',
    'refs/heads/free',
    /jobs cannot change it/,
  ],
  [
    'the branch of the owner',
    'closed',
    'refs/heads/main',
    /jobs cannot change it/,
  ],
  ['the branch of the owner', 'shared', 'refs/heads/main', /is checked out in/],
  [
    'a branch behind a link',
    'shared',
    'refs/heads/way/main',
    /a link is on the way/,
  ],
  [
    'a ref that is no branch',
    'shared',
    'refs/worktree/way',
    /jobs cannot change it/,
  ],
  [
    'a branch in its own folder',
    'closed',
    ['switch', '-qc', 'vespiary/top'],
    null,
  ],
  [
    'a branch below its own folder',
    'closed',
    ['switch', '-qc', 'vespiary/d/top'],
    /jobs cannot change it/,
  ],
];

describe('a commit of what a job left in a folder of the owner', () => {
  for (const file of [
    'HEAD',
    'packed-refs',
    'refs/heads/main',
    'modules/other/config',
    'modules/other/hooks/post-checkout',
  ]) {
    it(`does not write its message to ${file}, wherever links lead`, async t => {
      const work = await leftWork(t);
      if (!work) {
        return;
      }
      const target = join(work.common, file);
      const before = await readFile(target, 'utf8');
      const message = join(String(work.workspace.gitDir), 'COMMIT_EDITMSG');
      await symlink(relative(dirname(message), target), message);
      const { error } = await work.finalize(NO_KEY);
      assert.match(String(error), /failed to write commit object/);
      const after = await readFile(target, 'utf8');
      assert.equal(after, before);
    });
  }

  it('is not made where a link stands for the Git folder of the checkout', async t => {
    const work = await leftWork(t);
    if (!work) {
      return;
    }
    const { common, workspace } = work;
    const before = git(common, ['rev-parse', 'main']);
    const gitDir = String(workspace.gitDir);
    await rename(gitDir, `${gitDir}-aside`);
    await symlink('..', gitDir);
    const { error } = await work.finalize(NO_KEY);
    assert.match(String(error), /jobs cannot change it/);
    assert.equal(git(common, ['rev-parse', 'main']), before);
  });

  it('is not made unsigned where the repository turns signing on', async t => {
    const work = await leftWork(t);
    if (!work) {
      return;
    }
    const { root, baseCommit } = work.workspace;
    for (const [key, value] of NO_KEY) {
      git(work.common, ['config', key, value]);
    }
    const { error } = await work.finalize(null);
    assert.match(String(error), /failed to write commit object/);
    assert.equal(git(root, ['rev-parse', 'HEAD']), baseCommit);
  });
});

for (const [who, signingOf] of Object.entries(SIGNERS)) {
  describe(`the work of a job that ${who} signs`, () => {
    for (const [what, refs, how, refused] of PLACES) {
      it(`${refused ? 'does not go' : 'goes'} to ${what} where branches are ${refs}`, async t => {
        const work = await leftWork(t);
        if (!work) {
          return;
        }
        const { common, other, workspace } = work;
        const { root, gitDir, branch } = workspace;
        const signing = await signingOf(work);
        await chmod(join(common, 'refs/heads'), MODES[refs]);
        await symlink(
          '../../modules/other/refs/heads',
          join(common, 'refs/heads/way')
        );
        if (typeof how === 'string') {
          const own = join(String(gitDir), 'refs/worktree');
          await mkdir(own, { recursive: true });
          await symlink('../../../../refs/heads/free', join(own, 'way'));
          await writeFile(join(String(gitDir), 'HEAD'), `ref: ${how}\n`);
        } else if (how.length) {
          git(root, how);
        }
        /** @returns {string[]} All branches here and there */
        const branches = () =>
          [common, other].map(dir =>
            git(dir, [
              'for-each-ref',
              '--format=%(refname) %(objectname)',
              'refs/heads',
            ])
          );
        const before = branches();
        const { error, commit, kept } = await work.finalize(signing);
        if (refused) {
          assert.match(String(error), refused);
          assert.match(String(error), /Retry the job: it then goes on on its /);
          assert.match(String(kept), /^refs\/vespiary\//);
          assert.deepEqual(branches(), before);
          await work.prepare();
          const retried = await work.finalize(signing);
          assert.equal(retried.error, null);
          const tip = git(common, ['rev-parse', String(branch)]);
          assert.equal(tip, retried.commit);
          assert.equal(git(common, ['show', `${tip}:file`]), 'work');
          return;
        }
        assert.equal(error, null);
        assert.equal(git(root, ['rev-parse', 'HEAD']), commit);
        assert.equal(git(root, ['status', '--short']), '');
        const moved = branches()[0]
          .split('\n')
          .filter(line => !before[0].includes(line));
        const on = git(root, ['branch', '--show-current']);
        assert.deepEqual(moved, on ? [`refs/heads/${on} ${commit}`] : []);
      });
    }
  });
}

it('finds a branch in the shared folder, whatever the checkout says', async t => {
  const work = await leftWork(t);
  if (!work) {
    return;
  }
  const { common, other, workspace } = work;
  const { root, gitDir } = workspace;
  const signing = await SIGNERS.Git(work);
  await chmod(join(common, 'refs/heads'), MODES.shared);
  git(root, ['switch', '-qc', 'topic']);
  const before = git(root, ['rev-parse', 'HEAD']);
  git(root, ['push', '-q', other, 'topic']);
  await writeFile(join(String(gitDir), 'commondir'), '../../modules/other\n');
  await work.finalize(signing);
  assert.equal(git(other, ['rev-parse', 'topic']), before);
});

it('keeps work that it refuses in the shared folder', async t => {
  const work = await leftWork(t);
  if (!work) {
    return;
  }
  const { common, other, workspace } = work;
  const gitDir = String(workspace.gitDir);
  const signing = await SIGNERS.Git(work);
  await writeFile(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(join(gitDir, 'commondir'), '../../modules/other\n');
  const { kept } = await work.finalize(signing);
  const refs = ['for-each-ref', '--format=%(refname)', 'refs/vespiary'];
  assert.equal(git(common, refs), kept);
  assert.equal(git(other, refs), '');
});

it('leaves the work of a job alone if a link is on the way to its branch', async t => {
  const work = await leftWork(t, { branch: 'x/main' });
  if (!work) {
    return;
  }
  const { common, other } = work;
  const signing = await SIGNERS.Git(work);
  await chmod(join(common, 'refs/heads'), MODES.shared);
  const before = git(other, ['rev-parse', 'main']);
  await rename(join(common, 'refs/heads/x'), join(common, 'refs/heads/y'));
  await symlink('../../modules/other/refs/heads', join(common, 'refs/heads/x'));
  const { error } = await work.finalize(signing);
  assert.match(String(error), / is a link on the way to x\/main, /);
  assert.equal(git(other, ['rev-parse', 'main']), before);
  // It is no use to start it again.
  await assert.rejects(work.prepare(), /Queue the job again as a new one$/);
});

for (const [what, detached] of /** @type {const} */ ([
  ['a branch', false],
  ['no branch', true],
])) {
  it(`ends a commit on ${what} in the folder of the checkout, whatever takes its place`, async t => {
    const work = await leftWork(t);
    if (!work) {
      return;
    }
    const { home, paths, root, common, workspace } = work;
    const signing = await SIGNERS.Git(work);
    if (detached) {
      git(root, ['switch', '-q', '--detach']);
      git(workspace.root, ['switch', '-q', '--detach']);
    }
    const files = ['HEAD', 'MERGE_HEAD', 'MERGE_MSG'].map(name =>
      join(common, name)
    );
    await writeFile(files[1], `${git(root, ['rev-parse', 'HEAD'])}\n`);
    await writeFile(files[2], 'of the owner\n');
    const read = () => Promise.all(files.map(file => readFile(file, 'utf8')));
    const before = await read();
    const gitDir = String(workspace.gitDir);
    // Takes it right before the step that ends the commit.
    const bwrap = join(home, 'bwrap');
    await writeFile(
      bwrap,
      `#!/bin/sh
case "$*" in *'-m commit'*)
test -L '${gitDir}' || { mv '${gitDir}' '${gitDir}-aside' && ln -s .. '${gitDir}'; } ;;
esac
exec bwrap "$@"
`,
      { mode: 0o700 }
    );
    useJail(paths, bwrap);
    await work.finalize(signing);
    const taken = await lstat(gitDir);
    assert.ok(taken.isSymbolicLink());
    const after = await read();
    assert.deepEqual(after, before);
  });
}
