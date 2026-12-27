import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { isAccessible } from '#core/fs.mjs';
import { createPaths } from '#core/paths.mjs';
import { runCommand } from '#core/process.mjs';
import { createSourceGit } from '#sources/git.mjs';
import { pullSnapshot } from '#sources/snapshot.mjs';
import { git } from '#test/executor.mjs';
import { sandboxProblem, useTestJail } from '#test/git-jail.mjs';
import {
  createFakeRemote,
  FAKE_PRIVATE_KEY,
  fakeRemote,
} from '#test/remote.mjs';
import { readText } from '#test/repo.mjs';

import { renumber } from '../conflict-hunks.mjs';
import { OWN_GIT } from '../constants.mjs';
import { PermanentJobError } from '../errors.mjs';
import { dropJail } from '../git-jail/index.mjs';
import { stageAll, stageConflicts } from '../stage-files.mjs';
import { REFUSED } from '../workspace-context.mjs';
import {
  commitAll,
  isolated,
  job,
  lock,
  nested,
} from './fixtures/checkout.mjs';

/** @import {AddressInfo} from 'node:net' */
/** @import {TestContext} from 'node:test' */
/** Without them, git stops before it commits. */
const PERSON = {
  GIT_AUTHOR_NAME: 'Demo',
  GIT_AUTHOR_EMAIL: 'demo@example.com',
  GIT_COMMITTER_NAME: 'Demo',
  GIT_COMMITTER_EMAIL: 'demo@example.com',
};
/** Verify that Git never invoked the nested repository's trap.
 * @param {string} seen - Marker written by the trap
 * @param {string} [operation] - Operation being tested
 */
const assertTrapSilent = async (seen, operation) => {
  const ran = await isAccessible(seen);
  assert.equal(ran, false, operation);
};

/**
 * The Git commands that the docs give an owner for a folder of their own.
 *
 * @param {string} remote - The name in place of `<remote>`
 * @param {string[]} words - One word of each command wanted
 * @returns {Promise<string[][]>} Their arguments, in that order
 */
const ownGitCommands = async (remote, words) => {
  const docs = await readText('docs/security.md');
  const [, section = ''] = docs.split(
    '### Your own commands where jobs write\n'
  );
  const lines = (section.split('\n## ')[0] ?? '')
    .split('\n')
    .filter(line => line.startsWith('git '))
    .map(line => line.replaceAll('<remote>', remote).split(' ').slice(1));
  return words.map(word => {
    const found = lines.find(args => args.some(arg => arg.includes(word)));
    assert.ok(found, `the docs have a command with ${word}`);
    return found;
  });
};

/** Whether git does not know GIT_NO_LAZY_FETCH. */
const OLD = /^git version 2\.(?:\d|[1-3]\d|4[0-4])\./.test(
  git('/', ['--version'])
);

for (const committed of [false, true]) {
  it(`saves work with a repository in it, and runs nothing from there (committed ${committed})`, async t => {
    const { source, manager, context, project, finalize, trap, seen } =
      await isolated(t);
    const task = job('j_one');
    const workspace = await manager.prepare(task, project);
    const { cwd, branch } = workspace;
    await nested(join(cwd, 'sub'));
    if (committed) {
      commitAll(cwd, 'sub');
    }
    await trap(join(cwd, 'sub'));
    // Git takes this over its own config, but not over an option.
    await writeFile(
      join(cwd, '.gitmodules'),
      '[submodule "sub"]\n\tpath = sub\n\tignore = none\n'
    );
    await writeFile(join(cwd, 'new'), 'one\n');
    const options = {
      cwd,
      env: { ...context.worktreeEnv(workspace), ...PERSON },
    };
    const status = await context.probe(['status', '--porcelain'], options);
    assert.match(status ?? '', /^\?\? new$/m);
    await writeFile(join(source, 'README.md'), 'moved\n');
    commitAll(source, 'moved');

    const target = await manager.refreshBase?.(workspace, task, project, {});
    assert.ok(target);
    const { conflicts } = await manager.compareTarget(workspace, task, target);
    assert.deepEqual(conflicts, []);
    await manager.prepare({ ...task, branch }, project);
    const { error, committed: saved } = await finalize(workspace, task);
    assert.equal(error, null);
    assert.equal(saved, true);
    const files = git(cwd, [
      'ls-tree',
      '--format=%(objecttype) %(path)',
      'HEAD',
    ]);
    assert.equal(
      files,
      'blob .gitmodules\nblob README.md\nblob new\ncommit sub'
    );
    await assertTrapSilent(seen);
  });
}

it('runs nothing from a submodule in a kept review or a read-only job', async t => {
  const { source, manager, project, finalize, trap, seen } = await isolated(t);
  await nested(join(source, 'sub'));
  commitAll(source, 'sub');
  const reviewCommit = git(source, ['rev-parse', 'HEAD']);
  const review = job('j_review', {
    kind: 'review',
    mode: 'ro',
    parentId: 'j_work',
    metadata: { reviewCommit },
  });
  const task = job('j_read', { mode: 'ro' });
  for (const item of [review, task]) {
    const workspace = await manager.prepare(item, project);
    const { cwd } = workspace;
    await rm(join(cwd, 'sub'), { recursive: true });
    git(cwd, ['clone', '-q', join(source, 'sub'), 'sub']);
    await trap(join(cwd, 'sub'));
    await manager.prepare(item, project);
    await finalize(workspace, item);
  }
  await assertTrapSilent(seen);
});

for (const kind of ['nothing', 'a gate repair', 'a generated file']) {
  it(`runs nothing from a submodule when there is no change to commit (${kind})`, async t => {
    const { source, manager, project, finalize, trap, seen } =
      await isolated(t);
    const file = join(source, 'package-lock.json');
    await writeFile(file, 'target\n');
    await nested(join(source, 'sub'));
    commitAll(source, 'target');
    const target = git(source, ['rev-parse', 'HEAD']);
    await writeFile(file, 'approved\n');
    commitAll(source, 'approved');
    const mergeHead = git(source, ['rev-parse', 'HEAD']);
    const task = job('j_one', {
      createdBy: kind === 'nothing' ? 'owner' : 'merge-queue',
      metadata: {
        nothing: {},
        'a gate repair': { mergeHead, repairFrom: target },
        'a generated file': {
          mergeHead,
          generateFrom: target,
          reviewedBase: target,
          replayChange: true,
          prior: { files: ['package-lock.json'], hunks: [], intent: '' },
        },
      }[kind],
    });
    const workspace = await manager.prepare(task, project);
    const { cwd } = workspace;
    await rm(join(cwd, 'sub'), { recursive: true });
    git(cwd, ['clone', '-q', join(source, 'sub'), 'sub']);
    await trap(join(cwd, 'sub'));
    if (kind === 'nothing') {
      // The daemon takes the tag for a merge it still has to commit.
      git(cwd, ['tag', 'MERGE_HEAD']);
    } else {
      await writeFile(join(cwd, 'package-lock.json'), 'target\n');
    }
    const { error } = await finalize(workspace, task);
    await assertTrapSilent(seen);
    if (kind !== 'nothing') {
      assert.match(error ?? '', /undoes the approved change/);
    }
  });
}

/** A host that asks for a login.
 * @param {TestContext} t - Cleanup scope
 * @returns {Promise<string>} An address there */
const loginServer = async t => {
  const server = createServer((_, response) => {
    response.writeHead(401, { 'www-authenticate': 'Basic realm="x"' });
    response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = /** @type {AddressInfo} */ (server.address());
  return `http://127.0.0.1:${port}/bundle`;
};

/** Ways to a program of the job for a fetch in its submodule.
 * @type {Record<string, (program: string, url: string) => string[][]>} */
const FETCHES = {
  'its program': () => [['remote.origin.tagOpt', '--no-tags']],
  'a transport without a name': () => [['remote.origin.vcs', '']],
  'an address without a transport': () => [['remote.origin.url', '::x']],
  'a bundle that needs a login': (program, url) => [
    ['fetch.bundleURI', url],
    ['credential.helper', `!${program}`],
  ],
};

for (const [name, pairs] of Object.entries(FETCHES)) {
  it(`runs nothing from a submodule that both sides moved (${name})`, async t => {
    const { source, manager, project, seen } = await isolated(t);
    const url = await loginServer(t);
    const sub = join(source, 'sub');
    await nested(sub);
    commitAll(source, 'sub');
    const task = job('j_one');
    const workspace = await manager.prepare(task, project);
    const { cwd, branch } = workspace;
    git(cwd, ['clone', '-q', sub, 'sub']);
    for (const [dir, side] of [
      [join(cwd, 'sub'), 'mine'],
      [sub, 'theirs'],
    ]) {
      git(dir, ['commit', '-q', '--allow-empty', '-m', side]);
    }
    commitAll(cwd, 'mine');
    commitAll(source, 'theirs');
    // Git would ask this remote for the commit of the other side.
    const program = `touch '${seen}'; false`;
    for (const pair of [
      ['core.repositoryFormatVersion', '1'],
      ['extensions.partialClone', 'origin'],
      ['remote.origin.promisor', 'true'],
      ['remote.origin.uploadpack', program],
      ['alias.remote-', `!${program}`],
      ...pairs(program, url),
    ]) {
      git(join(cwd, 'sub'), ['config', ...pair]);
    }
    const target = await manager.refreshBase?.(workspace, task, project, {});
    assert.ok(target);
    // Git before 2.45 cannot be kept from the fetch.
    const refused = /Both sides moved the submodule sub\b.* Git 2\.45/;
    const compared = manager.compareTarget(workspace, task, target);
    if (OLD) {
      await assert.rejects(compared, refused);
    } else {
      const { conflicts } = await compared;
      assert.deepEqual(conflicts, ['sub']);
    }
    const prepared = manager.prepare({ ...task, branch }, project);
    if (OLD) {
      await assert.rejects(prepared, refused);
    } else {
      const { pendingMerge } = await prepared;
      assert.equal(pendingMerge, target);
    }
    await assertTrapSilent(seen);
  });
}

/** Commits in a submodule and in the repository above it.
 * @param {string} dir - The submodule @param {string} side - Subject */
const move = (dir, side) => {
  git(dir, ['commit', '-q', '--allow-empty', '-m', side]);
  const id = git(dir, ['rev-parse', 'HEAD']);
  const top = join(dir, '..');
  const [name] = dir.split('/').slice(-1);
  git(top, ['update-index', '--cacheinfo', `160000,${id},${name}`]);
  git(top, ['commit', '-qm', side]);
};

it('merges a submodule that one side renamed or removed', async t => {
  const { source, manager, project } = await isolated(t);
  await nested(join(source, 'renamed/sub'));
  await nested(join(source, 'removed'));
  await writeFile(join(source, 'renamed/page'), 'page\n');
  commitAll(source, 'submodules');
  const task = job('j_one');
  const workspace = await manager.prepare(task, project);
  const { cwd } = workspace;
  git(cwd, ['mv', 'renamed/page', 'page']);
  const id = git(cwd, ['rev-parse', ':renamed/sub']);
  git(cwd, ['update-index', '--add', '--cacheinfo', `160000,${id},new/sub`]);
  git(cwd, ['update-index', '--force-remove', 'renamed/sub', 'removed']);
  git(cwd, ['commit', '-qm', 'mine']);
  for (const name of ['renamed', 'removed']) {
    await rm(join(cwd, name), { recursive: true, force: true });
  }
  await mkdir(join(cwd, 'new/sub'), { recursive: true });
  for (const name of ['renamed/sub', 'removed']) {
    const dir = join(source, name);
    git(dir, ['commit', '-q', '--allow-empty', '-m', 'theirs']);
  }
  commitAll(source, 'theirs');
  const target = await manager.refreshBase?.(workspace, task, project, {});
  const compared = await manager.compareTarget(workspace, task, String(target));
  assert.deepEqual(compared.conflicts, ['removed']);
});

it('merges when only one side moved a submodule', async t => {
  const { source, manager, project } = await isolated(t);
  for (const name of ['one', 'two']) {
    await nested(join(source, name));
  }
  // The job could hide its own moves with this.
  await writeFile(
    join(source, '.gitmodules'),
    '[submodule "one"]\n\tpath = one\n\tignore = all\n'
  );
  commitAll(source, 'submodules');
  const task = job('j_one');
  const workspace = await manager.prepare(task, project);
  const { cwd } = workspace;
  git(cwd, ['clone', '-q', join(source, 'one'), 'one']);
  move(join(cwd, 'one'), 'mine');
  move(join(source, 'two'), 'theirs');
  const first = await manager.refreshBase?.(workspace, task, project, {});
  const compared = await manager.compareTarget(workspace, task, String(first));
  assert.deepEqual(compared.conflicts, []);

  move(join(source, 'one'), 'theirs');
  const next = await manager.refreshBase?.(workspace, task, project, {});
  const both = manager.compareTarget(workspace, task, String(next));
  await (OLD ? assert.rejects(both, /submodule one\b/) : both);
});

it('stays out of submodules that the user of the daemon always updates and compares', async t => {
  const { source, home, manager, project, finalize, trap, seen } =
    await isolated(t);
  await writeFile(
    join(home, '.gitconfig'),
    '[submodule]\n\trecurse = true\n[diff]\n\tsubmodule = diff\n'
  );
  const sub = join(source, 'sub');
  await nested(sub);
  await writeFile(
    join(source, '.gitmodules'),
    `[submodule "sub"]\n\tpath = sub\n\turl = ${sub}\n`
  );
  commitAll(source, 'sub');
  const task = job('j_one');
  const { cwd, branch } = await manager.prepare(task, project);
  const file = ['-c', 'protocol.file.allow=always'];
  git(cwd, [...file, 'submodule', 'update', '-q', '--init']);
  await writeFile(join(sub, 'file'), 'theirs\n');
  commitAll(sub, 'theirs');
  commitAll(source, 'theirs');
  git(join(cwd, 'sub'), ['fetch', '-q']);
  await trap(join(cwd, 'sub'));

  const merged = await manager.prepare({ ...task, branch }, project);
  await manager.compareTarget(merged, task, String(merged.baseCommit));
  const { error } = await finalize(merged, task);
  assert.equal(error, null);
  await assertTrapSilent(seen);
});

for (const [filter, remote] of [
  ['blob:none', 'origin'],
  ['tree:0', 'upstream'],
]) {
  it(`says what to do when a partial project folder lacks files for a merge (${filter})`, async t => {
    const { source, home, manager, project } = await isolated(t, 'path');
    git(source, ['config', 'uploadpack.allowFilter', 'true']);
    git(source, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
    const folder = join(home, 'folder');
    const from = `file://${source}`;
    git(home, ['clone', '-q', `--filter=${filter}`, from, folder]);
    await lock(folder);
    const partial = { ...project, source: folder };
    const task = job('j_one', { baseRef: 'origin/main' });
    const workspace = await manager.prepare(task, partial);
    await writeFile(join(workspace.cwd, 'README.md'), 'mine\n');
    await writeFile(join(source, 'README.md'), 'theirs\n');
    commitAll(source, 'theirs');
    git(folder, ['fetch', '-q']);

    const target = await manager.refreshBase?.(workspace, task, partial, {});
    const compare = () =>
      manager.compareTarget(workspace, task, String(target));
    if (remote !== 'origin') {
      git(folder, ['remote', 'rename', 'origin', remote]);
      await lock(folder);
    }
    /** @type {string} */
    let message = '';
    await assert.rejects(compare(), error => {
      assert.ok(error instanceof PermanentJobError, String(error));
      ({ message } = error);
      return true;
    });
    assert.ok(message.includes(`the partial clone ${folder} does not have`));
    assert.ok(message.includes(`whole repository from ${remote}, then retry`));
    assert.ok(message.endsWith(`${OWN_GIT} says how`));
    // The message has no command for a folder that jobs write. The docs have
    // them, after what to check there first.
    assert.doesNotMatch(message, /`|git (?:fetch|config|-C)/);
    const [load, unset] = await ownGitCommands(remote, [
      '--refetch',
      'partialclonefilter',
    ]);
    assert.equal(load.at(-1), remote);
    git(folder, load);
    const { conflicts } = await compare();
    assert.deepEqual(conflicts, ['README.md']);

    git(folder, unset);
    await writeFile(join(source, 'README.md'), 'later\n');
    commitAll(source, 'later');
    git(folder, ['fetch', '-q', remote]);
    const objects = git(folder, [
      'rev-list',
      '--objects',
      '--missing=print',
      '--all',
    ]);
    assert.doesNotMatch(objects, /^\?/m);
  });
}

it('keeps the error of a merge that fails for another reason', async t => {
  const { source, manager, context, project } = await isolated(t, 'path');
  await lock(source);
  const task = job('j_one', { baseRef: 'main' });
  const workspace = await manager.prepare(task, project);
  const { cwd } = workspace;
  const options = { cwd, env: context.worktreeEnv(workspace) };
  await writeFile(join(source, 'README.md'), 'theirs\n');
  commitAll(source, 'theirs');
  await writeFile(join(cwd, 'mine'), 'mine\n');
  commitAll(cwd, 'mine');
  // A damaged repository that is no partial clone.
  const tree = git(source, ['rev-parse', 'main^{tree}']);
  await rm(join(source, '.git/objects', tree.slice(0, 2), tree.slice(2)));
  for (const target of ['main', 'nothing']) {
    await assert.rejects(
      context.run(['merge-tree', '--write-tree', 'HEAD', target], options),
      error => {
        assert.ok(!(error instanceof PermanentJobError));
        assert.match(String(error), /git [\w-]+ failed: /);
        assert.doesNotMatch(String(error), /partial clone/);
        return true;
      }
    );
  }
});

const COMMANDS = [
  ['status', '--porcelain'],
  ['status', '--porcelain', '--untracked-files=no'],
  ['diff', '--name-only', '--diff-filter=U', '-z'],
  ['diff', '--name-only', '-z'],
  ['diff', '--quiet', 'HEAD', '--'],
  ['diff', '--check', 'HEAD'],
  ['diff', '--cached', '--raw'],
  ['diff', '--shortstat', 'HEAD', 'HEAD', '--'],
  ['diff-files', '--raw'],
  ['diff-index', 'HEAD'],
  ['ls-files', '--others', '--exclude-standard', '-z'],
  ['commit', '-qm', 'empty'],
  ['commit', '--amend', '--no-edit'],
  ['cherry-pick', '--no-commit', 'HEAD'],
  ['log', '--reverse', '--patch', 'HEAD^..HEAD'],
  ['restore', '--worktree', '--', 'README.md'],
  ['mv', '--', 'README.md', 'moved'],
  ['mv', '--', 'moved', 'README.md'],
  ['grep', '--cached', '-h', 'two'],
  ['merge-tree', '--write-tree', 'HEAD', 'HEAD^'],
  ['read-tree', '-m', '-u', 'HEAD', 'HEAD'],
  ['reset', '--mixed', 'HEAD'],
  ['reset', '--soft', 'HEAD'],
  ['reset', '--hard', 'HEAD'],
  ['worktree', 'prune'],
];

/** Makes a repository whose config names a program of the agent.
 * @param {string} dir - Its checkout
 * @param {string} seen - What the program leaves
 * @param {string} [attributes] - The file that sends its files there */
const plant = async (dir, seen, attributes = '.gitattributes') => {
  await nested(dir);
  git(dir, ['config', 'filter.job.clean', `touch '${seen}'; cat`]);
  await mkdir(join(dir, attributes, '..'), { recursive: true });
  await writeFile(join(dir, attributes), '* filter=job\n');
};

/** Where the agent leaves a repository, and what names its program there.
 * @type {Record<string, (dir: string, seen: string, home: string) => Promise<string>>} */
const TRAPS = {
  'a filter in .gitattributes': async (dir, seen) => {
    await plant(join(dir, 'sub'), seen);
    return 'sub';
  },
  'a filter in info/attributes': async (dir, seen) => {
    await plant(join(dir, 'sub'), seen, '.git/info/attributes');
    return 'sub';
  },
  'an fsmonitor': async (dir, seen) => {
    const sub = join(dir, 'sub');
    await nested(sub);
    git(sub, ['config', 'core.fsmonitor', `touch '${seen}'; false`]);
    return 'sub';
  },
  'a path with a space, a line break and a leading dash': async (dir, seen) => {
    await plant(join(dir, '-a b\nc'), seen);
    return '-a b\nc';
  },
  'a .git file': async (dir, seen, home) => {
    await plant(join(dir, 'sub'), seen);
    await rename(join(dir, 'sub/.git'), join(home, 'elsewhere'));
    await writeFile(join(dir, 'sub/.git'), `gitdir: ${home}/elsewhere\n`);
    return 'sub';
  },
  'a .git link': async (dir, seen, home) => {
    await plant(join(dir, 'sub'), seen);
    await rename(join(dir, 'sub/.git'), join(home, 'elsewhere'));
    await symlink(join(home, 'elsewhere'), join(dir, 'sub/.git'));
    return 'sub';
  },
  'a submodule in a submodule': async (dir, seen) => {
    await nested(join(dir, 'sub'));
    await plant(join(dir, 'sub/deeper'), seen);
    commitAll(join(dir, 'sub'), 'deeper');
    await writeFile(join(dir, 'sub/deeper/file'), 'two\n');
    return 'sub';
  },
};

for (const [name, trap] of Object.entries(TRAPS)) {
  it(`runs nothing from a repository in a checkout (${name})`, async t => {
    const { home, manager, context, project, seen } = await isolated(t);
    const workspace = await manager.prepare(job('j_one'), project);
    const { cwd } = workspace;
    const start = git(cwd, ['rev-parse', 'HEAD']);
    const sub = await trap(cwd, seen, home);
    await writeFile(
      join(cwd, '.gitmodules'),
      '[submodule "sub"]\n\tpath = sub\n\tignore = none\n[diff]\n\tignoreSubmodules = none\n'
    );
    const options = {
      cwd,
      env: { ...context.worktreeEnv(workspace), ...PERSON },
    };
    /** Git reads a file again whose size stays the same. */
    const arrange = async () => {
      await writeFile(join(cwd, 'intended'), 'new\n');
      git(cwd, ['add', '-N', 'intended']);
      git(cwd, ['-c', 'advice.addEmbeddedRepo=false', 'add', '-A', '--', sub]);
      await writeFile(join(cwd, sub, 'file'), 'two\n');
      await rm(seen, { force: true });
    };
    await arrange();
    git(cwd, ['status', '--porcelain']);
    const trapExists = await isAccessible(seen);
    assert.equal(trapExists, true, 'the trap works');

    for (const args of COMMANDS) {
      await arrange();
      await context.probe(args, options);
      await assertTrapSilent(seen, args.join(' '));
    }
    await arrange();
    await writeFile(join(cwd, 'README.md'), 'edited\n');
    const id = git(cwd, ['rev-parse', 'HEAD:README.md']);
    const sides = [1, 2, 3].map(n => `100644 ${id} ${n}\tREADME.md\n`);
    git(cwd, ['update-index', '--force-remove', 'README.md']);
    const input = sides.join('');
    await context.run(['update-index', '--index-info'], { ...options, input });
    await stageConflicts(context, options);
    const unmerged = git(cwd, ['ls-files', '--unmerged']);
    assert.equal(unmerged, '');
    await stageAll(context, options, new Set());
    await assertTrapSilent(seen, 'staging');
    const staged = git(cwd, ['diff', '--cached', '--name-only', '-z', start]);
    assert.deepEqual(
      new Set(staged.split('\0').filter(Boolean)),
      new Set(['.gitmodules', 'README.md', 'intended', sub])
    );
    for (const command of REFUSED) {
      await assert.rejects(context.run([command], options), /runs git in each/);
    }
  });
}

it('stages a new repository that no index has, and a link in place of one', async t => {
  const { home, manager, context, project, trap, seen } = await isolated(t);
  const workspace = await manager.prepare(job('j_one'), project);
  const { cwd } = workspace;
  await nested(join(cwd, 'sub'));
  commitAll(cwd, 'sub');
  await rename(join(cwd, 'sub'), join(home, 'other'));
  await trap(join(home, 'other'));
  await symlink(join(home, 'other'), join(cwd, 'sub'));
  await nested(join(cwd, 'new'));
  await trap(join(cwd, 'new'));
  const options = {
    cwd,
    env: { ...context.worktreeEnv(workspace), ...PERSON },
  };
  for (const args of COMMANDS.filter(([name]) =>
    /^(?:status|diff)/.test(name)
  )) {
    await context.probe(args, options);
  }
  await stageAll(context, options, new Set());
  await assertTrapSilent(seen);
  const modes = git(cwd, ['ls-files', '--format=%(objectmode) %(path)']);
  assert.equal(modes, '100644 README.md\n160000 new\n120000 sub');
});

/** Leaves the changes of a stash, as `git merge --autostash` does.
 * @type {Record<string, (dir: string, gitDir: string, id: string) => Promise<void>>} */
const AUTOSTASHES = {
  'a file': (_, gitDir, id) =>
    writeFile(join(gitDir, 'MERGE_AUTOSTASH'), `${id}\n`),
  'a packed ref': async dir => {
    const id = git(dir, ['rev-parse', 'refs/heads/kept']);
    git(dir, ['pack-refs', '--all']);
    const common = git(dir, ['rev-parse', '--git-common-dir']);
    const file = join(common, 'packed-refs');
    const text = await readFile(file, 'utf8');
    await writeFile(file, text.replace('\n', `\n${id} MERGE_AUTOSTASH\n`));
  },
  // One deletion does not remove both.
  'a ref packed twice': async (dir, _, id) => {
    git(dir, ['pack-refs', '--all']);
    const common = git(dir, ['rev-parse', '--git-common-dir']);
    const file = join(common, 'packed-refs');
    const text = await readFile(file, 'utf8');
    const line = `${id} MERGE_AUTOSTASH\n`;
    await writeFile(file, text.replace('\n', `\n${line}${line}`));
  },
  'a merge under way': async (_, gitDir, id) => {
    await writeFile(join(gitDir, 'MERGE_AUTOSTASH'), `${id}\n`);
    await writeFile(join(gitDir, 'MERGE_HEAD'), `${id}\n`);
  },
};

for (const [name, leave] of Object.entries(AUTOSTASHES)) {
  it(`applies no autostash of a job when it commits (${name})`, async t => {
    const { manager, context, project, finalize, trap, seen, noSandbox } =
      await isolated(t);
    if (noSandbox) {
      t.skip(noSandbox);
      return;
    }
    const task = job('j_one');
    const workspace = await manager.prepare(task, project);
    const { cwd } = workspace;
    await nested(join(cwd, 'sub'));
    commitAll(cwd, 'sub');
    await writeFile(join(cwd, 'README.md'), 'stashed\n');
    const id = git(cwd, ['stash', 'create']);
    git(cwd, ['checkout', '-q', '--', 'README.md']);
    git(cwd, ['update-ref', 'refs/heads/kept', id]);
    const hide = () => leave(cwd, String(workspace.gitDir), id);
    await hide();
    await writeFile(join(cwd, 'new'), 'one\n');
    await trap(join(cwd, 'sub'));
    const { error } = await finalize(workspace, task);
    assert.equal(error, null);
    await assertTrapSilent(seen);
    assert.equal(git(cwd, ['rev-parse', 'refs/heads/kept']), id);
    const readme = await readFile(join(cwd, 'README.md'), 'utf8');
    assert.equal(readme, '# demo\n');
    const status = git(cwd, ['status', '--porcelain', '--ignore-submodules']);
    assert.equal(status, '');

    const options = {
      cwd,
      env: { ...context.worktreeEnv(workspace), ...PERSON },
    };
    for (const args of [
      ['commit', '-C', 'HEAD'],
      ['commit', '--amend', '--no-edit'],
      ['reset', '--soft', 'HEAD'],
      ['reset', '--mixed', 'HEAD'],
      ['reset', '--hard', 'HEAD'],
    ]) {
      await hide();
      await writeFile(join(cwd, 'sub/file'), 'two\n');
      const done = await context.probe(args, options);
      // During a merge, git refuses the other forms of both commands.
      assert.ok(done !== null || name === 'a merge under way');
      await assertTrapSilent(seen, args.join(' '));
    }
  });
}

/** Leaves a stash whose sides moved a submodule, and a repository for it in the
 * git dir of the checkout, from which git would fetch their commits.
 * @param {string} dir - Checkout @param {string} gitDir - Its own git dir
 * @param {string[][]} config - Names a program */
const leaveMoves = async (dir, gitDir, config) => {
  /**
   * @param {string[]} args @param {string} input
   * @returns {string}
   */
  const write = (args, input) =>
    execFileSync('git', args, { cwd: dir, input, encoding: 'utf8' }).trim();
  const text = '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n';
  const file = write(['hash-object', '-w', '--stdin'], text);
  const mode = `100644,${file},.gitmodules`;
  git(dir, ['update-index', '--add', '--cacheinfo', mode]);
  /**
   * @param {string} id - Of a commit that is missing
   * @returns {string}
   */
  const tree = id => {
    const moved = `160000,${id.repeat(40)},sub`;
    git(dir, ['update-index', '--add', '--cacheinfo', moved]);
    return git(dir, ['write-tree', '--missing-ok']);
  };
  const base = git(dir, ['commit-tree', tree('2'), '-m', 'base']);
  const index = git(dir, ['commit-tree', tree('2'), '-p', base, '-m', 'index']);
  const parents = ['-p', base, '-p', index];
  const id = git(dir, ['commit-tree', tree('3'), ...parents, '-m', 'stash']);
  tree('1');
  const inner = join(gitDir, 'modules/sub');
  await mkdir(join(gitDir, 'modules'), { recursive: true });
  // Not itself: older versions of git would then fetch from there without end.
  const from = join(gitDir, 'modules/empty');
  for (const path of [inner, from]) {
    git(dir, ['init', '-q', '--bare', path]);
  }
  for (const pair of [
    ['core.repositoryFormatVersion', '1'],
    ['extensions.partialClone', 'origin'],
    ['remote.origin.promisor', 'true'],
    ['remote.origin.url', from],
    ...config,
  ]) {
    git(dir, [`--git-dir=${inner}`, 'config', ...pair]);
  }
  await writeFile(join(gitDir, 'MERGE_AUTOSTASH'), `${id}\n`);
};

/** @type {Record<string, (seen: string, url: string) => string[][]>} */
const PROGRAMS = {
  'its program': seen => [
    ['remote.origin.uploadpack', `touch '${seen}'; false`],
  ],
  'a bundle that needs a login': (seen, url) => [
    ['fetch.bundleURI', url],
    ['credential.helper', `!touch '${seen}'; false`],
  ],
};

for (const [name, config] of Object.entries(PROGRAMS)) {
  it(`fetches nothing for a stash whose sides moved a submodule (${name})`, async t => {
    const { home, manager, context, project, finalize, seen } =
      await isolated(t);
    const url = await loginServer(t);
    const task = job('j_one');
    const workspace = await manager.prepare(task, project);
    const { cwd } = workspace;
    const start = git(cwd, ['rev-parse', 'HEAD']);
    const arrange = async () => {
      git(cwd, ['update-ref', '--no-deref', 'HEAD', start]);
      git(cwd, ['read-tree', start]);
      const gitDir = String(workspace.gitDir);
      await leaveMoves(cwd, gitDir, config(seen, url));
      // Without them on disk, both would count as deleted.
      await mkdir(join(cwd, 'sub'), { recursive: true });
      const text = git(cwd, ['show', ':.gitmodules']);
      await writeFile(join(cwd, '.gitmodules'), `${text}\n`);
    };
    await arrange();
    await writeFile(join(cwd, 'new'), 'new\n');
    await finalize(workspace, task);
    await assertTrapSilent(seen);

    const env = { ...context.worktreeEnv(workspace), ...PERSON };
    for (const args of [
      ['commit', '-qm', 'one'],
      ['commit', '-C', 'HEAD'],
      ['commit', '--amend', '--no-edit'],
    ]) {
      await arrange();
      await context.run(args, { cwd, env });
      await assertTrapSilent(seen, args.join(' '));
    }
    await arrange();
    // The server answers in this process, so nothing may block it.
    const plain = { PATH: String(process.env.PATH), HOME: home, ...PERSON };
    const control = ['commit', '-qm', 'control'];
    await runCommand('git', control, { cwd, env: plain });
    const trapExists = await isAccessible(seen);
    assert.equal(trapExists, true, 'the trap works');
  });

  it(`keeps what a job left in the git dir of a file project out of its next snapshot (${name})`, async t => {
    await using server = await createFakeRemote();
    const home = await mkdtemp(join(tmpdir(), 'vespiary-snapshot-'));
    const paths = createPaths(home);
    t.after(async () => {
      dropJail(paths);
      await rm(home, { recursive: true, force: true });
    });
    const noSandbox = await sandboxProblem(paths);
    if (noSandbox) {
      t.skip(noSandbox);
      return;
    }
    await useTestJail(paths);
    const site = join(server.dir, 'site');
    await mkdir(join(site, 'sub'), { recursive: true });
    await writeFile(join(site, 'sub/page'), 'one\n');
    const repoDir = paths.repo('site');
    const input = {
      home,
      project: 'p_site',
      repoDir,
      remote: fakeRemote({ kind: 'sftp', root: 'site' }),
      credentials: { privateKey: FAKE_PRIVATE_KEY },
      tools: server.tools,
      git: createSourceGit(),
      sync: {},
      clock: { now: () => Date.now() },
      force: true,
    };
    await pullSnapshot(input);
    const seen = join(repoDir, '.git', 'seen');
    const url = await loginServer(t);
    await rm(join(repoDir, 'sub'), { recursive: true });
    git(repoDir, ['read-tree', '--empty']);
    await leaveMoves(repoDir, join(repoDir, '.git'), config(seen, url));
    const marks = ['update-index', '--skip-worktree', '.gitmodules', 'sub'];
    git(repoDir, marks);

    await writeFile(join(site, 'new'), 'new\n');
    const { changed } = await pullSnapshot(input);
    assert.equal(changed, true);
    await assertTrapSilent(seen);
    const files = git(repoDir, ['ls-tree', '-r', '--name-only', 'HEAD']);
    assert.equal(files, 'new\nsub/page');
    const page = await readFile(join(repoDir, 'sub/page'), 'utf8');
    assert.equal(page, 'one\n');
  });
}

/** What else git can take for work it has to finish. */
const LEFT = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'REBASE_HEAD',
  'AUTO_MERGE',
  'BISECT_LOG',
  'rebase-merge/autostash',
  'rebase-merge/git-rebase-todo',
  'rebase-apply/autostash',
  'rebase-apply/applying',
  'sequencer/todo',
];

it('runs nothing from a submodule for work a job left half done', async t => {
  const { manager, context, project, trap, seen } = await isolated(t);
  const workspace = await manager.prepare(job('j_one'), project);
  const { cwd } = workspace;
  await nested(join(cwd, 'sub'));
  commitAll(cwd, 'sub');
  await trap(join(cwd, 'sub'));
  const gitDir = String(workspace.gitDir);
  const id = git(cwd, ['rev-parse', 'HEAD']);
  const options = {
    cwd,
    env: { ...context.worktreeEnv(workspace), ...PERSON },
  };
  const steps = COMMANDS.filter(([command]) =>
    /^(?:commit|reset|restore|cherry-pick|read-tree|mv)$/.test(command)
  );
  for (const name of LEFT) {
    for (const args of steps) {
      const [top] = name.split('/');
      await mkdir(join(gitDir, name, '..'), { recursive: true });
      await writeFile(join(gitDir, name), `${id}\n`);
      await writeFile(join(cwd, 'sub/file'), 'two\n');
      await context.probe(args, options);
      await assertTrapSilent(seen, `${name}: ${args.join(' ')}`);
      await rm(join(gitDir, top), { recursive: true, force: true });
    }
  }
});

it('takes a submodule the project ignores for no change', async t => {
  const { source, manager, project, finalize } = await isolated(t);
  await nested(join(source, 'sub'));
  await writeFile(
    join(source, '.gitmodules'),
    '[submodule "sub"]\n\tpath = sub\n\tignore = all\n'
  );
  commitAll(source, 'sub');
  const reviewCommit = git(source, ['rev-parse', 'HEAD']);
  const review = job('j_review', {
    kind: 'review',
    mode: 'ro',
    parentId: 'j_work',
    metadata: { reviewCommit },
  });
  for (const task of [review, job('j_read', { mode: 'ro' }), job('j_one')]) {
    const workspace = await manager.prepare(task, project);
    const { cwd } = workspace;
    await rm(join(cwd, 'sub'), { recursive: true });
    git(cwd, ['clone', '-q', join(source, 'sub'), 'sub']);
    git(join(cwd, 'sub'), ['commit', '-q', '--allow-empty', '-m', 'moved']);
    await manager.prepare(task, project);
    const result = await finalize(workspace, task);
    assert.equal(result.error, null);
    assert.equal(result.committed, false);
    if (task === review) {
      await writeFile(join(cwd, 'README.md'), 'a longer new text\n');
      await assert.rejects(manager.prepare(task, project), /tracked changes/);
    }
  }
});

it('never moves a submodule that is named like a migration', async t => {
  const { source, home } = await isolated(t);
  const dir = 'src/store/migrations';
  await mkdir(join(source, dir), { recursive: true });
  await writeFile(join(source, dir, '001_theirs.mjs'), 'theirs\n');
  await nested(join(source, 'sub'));
  commitAll(source, 'base');
  const base = git(source, ['rev-parse', 'HEAD']);
  // Git takes it for a renamed one, which is not among the changed files.
  const path = join(source, dir, '001_mine.mjs');
  await rename(join(source, 'sub'), path);
  await rename(join(path, '.git'), join(home, 'elsewhere'));
  await writeFile(join(path, '.git'), `gitdir: ${home}/elsewhere\n`);
  git(source, ['-c', 'advice.addEmbeddedRepo=false', 'add', '-A']);
  const config = join(home, 'elsewhere/config');
  const before = await readFile(config, 'utf8');
  const report = { files: [], hunks: [], intent: '' };
  /**
   * @param {string[]} args
   * @returns {Promise<string>}
   */
  const run = async args => git(source, args);
  await assert.rejects(renumber(run, source, base, report), /Unsafe conflict/);
  const after = await readFile(config, 'utf8');
  assert.equal(after, before);
});

it('starts nothing else with a commit, and believes no list of new files in the index', async t => {
  const { manager, context, project } = await isolated(t);
  const workspace = await manager.prepare(job('j_one'), project);
  const { cwd } = workspace;
  const trace = join(String(workspace.commonDir), 'trace');
  const env = {
    ...context.worktreeEnv(workspace),
    ...PERSON,
    GIT_TRACE: trace,
  };
  git(cwd, ['update-index', '--untracked-cache']);
  git(cwd, ['status']);
  const index = join(String(workspace.gitDir), 'index');
  const before = await readFile(index);
  assert.ok(before.includes('UNTR'));
  await writeFile(join(cwd, 'new'), 'new\n');
  await stageAll(context, { cwd, env }, new Set());
  const after = await readFile(index);
  assert.equal(after.includes('UNTR'), false);
  await context.run(['commit', '-qm', 'new'], { cwd, env });
  const text = await readFile(trace, 'utf8');
  assert.match(text, /built-in: git commit/);
  assert.doesNotMatch(text, /run_command/);
});

/** Git commands the executor may run, and why none starts a git that looks at a
 * checkout. The options of our own git do not reach one of those. */
const ALLOWED = {
  'index-pack': 'checks a pack in a repository of our own',
  add: 'only without an agent user, as the runners refuse it',
  'cat-file': 'reads objects',
  'check-ref-format': 'reads its argument',
  'checkout-index': 'writes files of a review export, in a sandbox',
  'cherry-pick': 'only --no-commit, and without fetches in submodules',
  clone: 'has --no-checkout',
  commit: 'finds no autostash and starts no maintenance',
  'commit-tree': 'writes an object',
  config: 'reads settings',
  diff: 'has the option of the runners',
  'diff-files': 'has the option of the runners',
  'diff-tree': 'compares two commits',
  fetch: 'runs elsewhere, or in a project folder of the owner',
  'for-each-ref': 'reads refs',
  grep: 'reads the index or a commit',
  'hash-object': 'writes an object',
  init: 'makes a repository of our own',
  lfs: 'loads files into a repository of our own',
  log: 'compares commits',
  'ls-files': 'reads names',
  'ls-remote': 'needs no checkout',
  'ls-tree': 'reads a commit',
  'merge-base': 'reads commits',
  'merge-tree': 'reads commits, without fetches in submodules',
  mktree: 'writes an object',
  mv: 'moves files only, see renumber',
  'pack-objects': 'reads commits',
  push: 'runs in a repository of our own',
  'read-tree': 'never updates submodules',
  remote: 'reads and sets the address of the shared clone',
  reset: 'at most stores an autostash, which reads no files',
  restore: 'never updates submodules',
  'rev-list': 'reads commits',
  'rev-parse': 'reads refs',
  status: 'has the option of the runners',
  'symbolic-ref': 'reads a ref',
  'update-index': 'takes the commit of a submodule from its refs',
  'update-ref': 'writes refs',
  version: 'reads nothing',
  worktree: 'only add, which resets the new checkout, and prune',
  'write-tree': 'writes an object',
  // No commands, but a kind of request and a remote.
  login: '',
  origin: '',
};
/** These start git in a submodule, or change its config, at least in some form. */
const RISKY = [
  ...REFUSED,
  'clean',
  'commit',
  'diff',
  'diff-files',
  'diff-index',
  'mv',
  'status',
];
/** For these the runners add an option. */
const SAFE = new Set(['commit', 'diff', 'diff-files', 'diff-index', 'status']);
/** Forms that finish work a job left, or look at a checkout. */
const BAD_FORMS =
  /'--(?:continue|skip|abort|quit|autostash)'|'commit',[^\]]*'(?:-a|--all)'|'worktree',\s*'(?:remove',(?!\s*'--force')|move|repair)/;

/** Places of the risky commands outside the runners of `createWorkspaceContext`,
 * which keep git out of repositories in a checkout. Say here why each cannot
 * start git in one. */
const ELSEWHERE = {
  // Own fetch and diff repositories without a checkout, and two commits.
  'src/git/queue/containment.mjs': ['diff'],
  'src/git/queue/equivalence.mjs': ['diff'],
  'src/git/queue/integration.mjs': ['diff', 'diff'],
  'src/git/range-diff.mjs': ['diff'],
  'src/sources/writes.mjs': ['diff'],
  // The files it pulls never have a `.git`, and agents cannot write there.
  'src/sources/snapshot.mjs': ['add', 'commit', 'status'],
  // Has the option itself.
  'src/janitor/worktrees.mjs': ['status'],
  // Only without an agent user.
  'src/executor/merge-work.mjs': ['add', 'add', 'add', 'add'],
  // A way to merge, and the commands its runners refuse.
  'src/executor/finalize.mjs': ['rebase'],
  'src/executor/workspace-context.mjs': ['add'],
  // Only of files.
  'src/executor/conflict-hunks.mjs': ['mv'],
};

/** What can stand before a command: spread lists, `-c`, `-C` and long options,
 * each with a literal, a template or a variable as its value. */
const GLOBAL = String.raw`(?:\s*(?:\.\.\.\w[\w.]*(?:\([^)]*\))?|'-[cC]',\s*(?:'[^']*'|[\w.]+|${'`[^`]*`'})|'--[^']*'|${'`--[^`]*`'}),)*\s*`;

/** The scan knows a command as the first plain string of an array, or of the
 * arguments of `run`, `probe`, `list`, `git` or `gitTry`. It does not see one
 * that a variable names. */
it('has no other git command that could start git in a repository in a checkout', async () => {
  const root = fileURLToPath(new URL('../../..', import.meta.url));
  const files = await readdir(join(root, 'src'), { recursive: true });
  const calls = new RegExp(
    String.raw`\b(?:run|probe|list|git|gitTry|runGit|readGit)\(\s*(?:context,\s*options,\s*)?\[?${GLOBAL}'([a-z][a-z-]*)'\s*[,\])]`,
    'g'
  );
  const risky = new RegExp(
    String.raw`(?:(?<!\w)\[|\b(?:run|probe|git|gitTry|runGit|readGit)\()${GLOBAL}'(${RISKY.join('|')})'\s*[,\])]`,
    'g'
  );
  /** @type {Record<string, string[]>} */
  const found = {};
  const unknown = [];
  for (const name of files) {
    const path = `src/${name.replaceAll('\\', '/')}`;
    if (!path.endsWith('.mjs') || path.includes('__tests__')) {
      continue;
    }
    const text = await readFile(join(root, path), 'utf8');
    // The other files of the executor use its runners.
    const direct =
      /\b(?:git|gitTry|runGit|readGit)\b[^}]*\} from '(?:\.|#executor)\/git\.mjs'|['"]git'[,)]|\bgit\.(?:run|probe)\(|\bHARDENED_GIT\b/;
    const executor = path.startsWith('src/executor/');
    if (!executor && !direct.test(text)) {
      continue;
    }
    if (executor) {
      const names = Array.from(text.matchAll(calls), m => m[1]);
      unknown.push(
        ...names.filter(command => !Object.hasOwn(ALLOWED, command))
      );
      assert.doesNotMatch(text, BAD_FORMS, path);
    }
    const commands = Array.from(text.matchAll(risky), m => m[1]);
    const guarded =
      executor && !direct.test(text)
        ? commands.filter(command => !SAFE.has(command))
        : commands;
    if (guarded.length) {
      found[path] = guarded.toSorted();
    }
  }
  assert.deepEqual(unknown, []);
  assert.deepEqual(found, ELSEWHERE);
  for (const [text, command] of [
    ["run(['-C', dir, 'status'])", 'status'],
    ["git('--no-pager', `--git-dir=${dir}`, 'stash', 'list')", 'stash'],
    ["x = ['-c', `a=${b}`, ...flags(c), 'rebase', 'x']", 'rebase'],
  ]) {
    const seen = Array.from(text.matchAll(risky), m => m[1]);
    assert.deepEqual(seen, [command]);
  }
});
