/** @import { Project } from '#services/types.d.ts' */
/** @import { Workspace, WorkspaceManager } from '../workspace-types.d.ts' */
/** @import { Paths } from '#core/types.d.ts' */
/** @import { Logger } from 'pino' */

import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import fs, {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve } from 'node:path';
import { it } from 'node:test';

import { pathExists } from '#core/file-entry.mjs';
import { git } from '#test/executor.mjs';

import { addCheckout } from '../checkouts.mjs';
import { useJail } from '../git-jail/index.mjs';
import { createWorkspaceContext } from '../workspace-context.mjs';
import { clean, jailHome, jailJob } from './fixtures/jail-home.mjs';

/** @import {Job} from '#services/types.d.ts' */
/** @import { TestContext } from 'node:test' */
/** @typedef {NonNullable<Awaited<ReturnType<typeof jailHome>>>} Home */

const KINDS = /** @type {const} */ (['a clone', 'a project folder']);

/** So many that Git needs some time for them. */
const FILES = Array.from({ length: 400 }, (_, i) => `file-${i}`);

/**
 * A project with a first checkout. In a folder of the owner, whose repository
 * the jobs share, something is staged.
 *
 * @param {TestContext} t - Cleanup
 * @param {(typeof KINDS)[number]} kind - Where the repository is
 * @returns {Promise<{ project: Project; prepare: (id: string, fields?: Partial<Job>) => Promise<Workspace>; common: string; list: string; made: string; home: string; root: string; paths: Paths; deps: { paths: Paths; env: Record<string, string>; log: Logger; isolated: boolean; }; manager: WorkspaceManager; } | null>}
 */
const projectOf = async (t, kind) => {
  const h = await jailHome(t);
  if (!h) {
    return null;
  }
  await Promise.all(
    FILES.map(name => writeFile(join(h.root, name), `${name}\n`))
  );
  git(h.root, ['add', '-A']);
  git(h.root, ['commit', '-qm', 'files']);
  await writeFile(join(h.root, 'staged'), 'of the owner\n');
  git(h.root, ['add', 'staged']);
  await chmod(join(h.root, '.git'), 0o755);
  await chmod(h.root, 0o755);

  const project =
    kind === 'a clone'
      ? h.project
      : /** @type {typeof h.project} */ ({
          ...h.project,
          id: 'p_folder',
          name: 'folder',
          sourceKind: 'path',
          source: h.root,
        });
  /** @param {string} id - Job
   * @param {Partial<Job>} [fields] - More of it
   * @returns {Promise<Workspace>}
   */
  const prepare = (id, fields) =>
    h.manager.prepare(jailJob(id, fields), project);
  const first = await prepare('j_first');
  const common = String(first.commonDir);
  const kept = join(common, 'modules/kept');
  await mkdir(kept, { recursive: true });
  await writeFile(join(kept, 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(join(kept, 'file'), 'content\n');

  const list = join(common, 'worktrees');

  return {
    ...h,
    project,
    prepare,
    common,
    list,
    made: join(common, 'new-j_next'),
  };
};

/** @typedef {NonNullable<Awaited<ReturnType<typeof projectOf>>>} Repository */

/**
 * Leaves the checkout of `j_next` as if the daemon had stopped while it made it.
 *
 * @param {Repository} p - The project
 * @param {boolean} named - Whether its entry was in the list by then
 * @returns {Promise<string>} The checkout's folder
 */
const cutOff = async (p, named) => {
  const { root, gitDir } = await p.prepare('j_next');
  await writeFile(join(root, 'left'), '');
  await mkdir(p.made, { mode: 0o700 });
  if (!named) {
    await rename(String(gitDir), join(p.made, 'j_next'));
  }
  await chmod(root, 0o3700);

  return root;
};

/**
 * The files below a folder, links left alone: what a test plants may loop. The
 * folders that jobs change themselves are left out at the top.
 *
 * @param {string} folder - The folder
 * @param {string} [under] - The path below it
 * @returns {Promise<string[]>} The files, relative to the folder
 */
const ownFiles = async (folder, under = '') => {
  const entries = await readdir(join(folder, under), { withFileTypes: true });
  const found = await Promise.all(
    entries.map(async entry => {
      const name = join(under, entry.name);
      if (entry.isFile()) {
        return [name];
      }
      const changed = /^(?:objects|refs|logs|worktrees)$/.test(name);
      return entry.isDirectory() && !changed ? ownFiles(folder, name) : [];
    })
  );
  return found.flat();
};

/**
 * What is in a shared Git folder besides what jobs change themselves.
 *
 * @param {string} common - The folder
 * @returns {Promise<Record<string, string>>} The files and their content
 */
const closedFiles = async common => {
  const files = await ownFiles(common);
  const texts = await Promise.all(
    files.map(name => readFile(join(common, name), 'base64'))
  );

  return Object.fromEntries(files.map((name, i) => [name, texts[i]]));
};

/**
 * A job that puts a link in the place of a new entry: as soon as it is there, or
 * while git writes the index in it.
 *
 * @param {string} list - The list of checkouts
 * @param {{ target: string, late: boolean }} how - Where the link leads, and when
 * @returns {() => void} Ends the job
 */
const takeEntry = (list, { target, late }) => {
  const known = new Set(readdirSync(list));
  let over = false;
  /** Looks again whenever nothing else waits, as git is quick. */
  const look = () => {
    if (over) {
      return;
    }
    try {
      const name = readdirSync(list).find(one => !known.has(one));
      if (name && (!late || existsSync(join(list, name, 'index.lock')))) {
        renameSync(join(list, name), join(list, 'aside'));
        symlinkSync(target, join(list, name));
        return;
      }
    } catch {
      // It came too late.
    }
    setImmediate(look);
  };
  look();

  return () => {
    over = true;
  };
};

/** Files of an entry that Git makes besides `gitdir`. */
const LINKED = ['HEAD', 'ORIG_HEAD', 'commondir', 'index'];

/**
 * A job that acts between any two steps of the daemon. As soon as a new name is
 * in the list, it puts a folder of its own there, with links to a file of the
 * daemon where the files of an entry are.
 *
 * @param {TestContext} t - Ends it
 * @param {string} list - The list of checkouts
 * @param {string} target - The file
 * @param {boolean} late - Whether each link waits until a file is there
 * @returns {Promise<() => void>}
 */
const placeFolder = async (t, list, target, late) => {
  const own = join(list, 'own');
  await mkdir(own);
  await chmod(own, 0o2770);
  await writeFile(join(own, 'locked'), '');
  const known = new Set([...readdirSync(list), 'aside']);
  let folder = '';
  /** Does what it can do at this moment. */
  const act = () => {
    try {
      const name = readdirSync(list).find(one => !known.has(one));
      if (name && !folder) {
        folder = join(list, name);
        renameSync(folder, join(list, 'aside'));
        renameSync(own, folder);
      }
      for (const file of folder ? LINKED : []) {
        const path = join(folder, file);
        const info = lstatSync(path, { throwIfNoEntry: false });
        if (late ? info?.isFile() && info.size > 0 : !info) {
          rmSync(path, { force: true });
          symlinkSync(target, path);
        }
      }
    } catch {
      // It came too late.
    }
  };
  for (const [name, real] of Object.entries(fs)) {
    if (typeof real === 'function') {
      t.mock.method(
        fs,
        /** @type {any} */ (name),
        (/** @type {any[]} */ ...args) => {
          act();
          return /** @type {any} */ (real)(...args);
        }
      );
    }
  }
  syncBuiltinESMExports();
  let over = false;
  /** Stays at it for a while, as a step of the daemon can be in another thread. */
  const keepAt = () => {
    const end = performance.now() + (folder ? 0.3 : 0);
    do {
      act();
    } while (performance.now() < end);
    if (!over) {
      setImmediate(keepAt);
    }
  };
  keepAt();

  return () => {
    over = true;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  };
};

for (const kind of KINDS) {
  for (const [what, late] of /** @type {const} */ ([
    ['writes to', false],
    ['opens', true],
  ])) {
    it(`never ${what} a file of the daemon where a job leads the entry of a new checkout of ${kind}`, async t => {
      const p = await projectOf(t, kind);
      if (!p) {
        return;
      }
      const key = join(p.home, 'master.key');
      const before = await readFile(key, 'utf8');
      const stop = await placeFolder(t, p.list, key, late);
      t.after(stop);
      await p.prepare('j_next').catch(() => {});
      stop();
      const after = await readFile(key, 'utf8');
      assert.equal(after, before);
      const { mode } = await lstat(key);
      assert.equal(mode & 0o7777, 0o600);
    });
  }

  for (const [what, how] of /** @type {const} */ ([
    ['writes nothing', { target: '..', late: false }],
    ['deletes nothing', { target: '../modules', late: true }],
  ])) {
    it(`${what} where a job leads the entry of a new checkout of ${kind}`, async t => {
      const p = await projectOf(t, kind);
      if (!p) {
        return;
      }
      const before = await closedFiles(p.common);
      const stop = takeEntry(p.list, how);
      await p.prepare('j_next').catch(() => {});
      stop();
      const after = await closedFiles(p.common);
      assert.deepEqual(after, before);
    });
  }

  it(`puts a whole entry into the list of ${kind}, open to jobs`, async t => {
    const p = await projectOf(t, kind);
    if (!p) {
      return;
    }
    const { root, gitDir, branch } = await p.prepare('j_next');
    assert.equal(gitDir, join(p.list, 'j_next'));
    const infos = await Promise.all(
      ['.', 'logs', 'logs/HEAD', 'HEAD', 'index'].map(name =>
        lstat(join(p.list, 'j_next', name))
      )
    );
    assert.deepEqual(
      infos.map(({ mode }) => mode & 0o7777),
      [0o2770, 0o2770, 0o660, 0o660, 0o660]
    );
    assert.equal(git(root, ['status', '--short', '--branch']), `## ${branch}`);
    assert.equal(git(root, ['rev-parse', '--absolute-git-dir']), gitDir);
    const names = await readdir(p.list);
    assert.deepEqual(names.toSorted(), ['j_first', 'j_next']);
    const left = await pathExists(p.made);
    assert.equal(left, false);
  });

  it(`makes a checkout of ${kind} that is behind a link`, async t => {
    const p = await projectOf(t, kind);
    if (!p) {
      return;
    }
    const place = kind === 'a clone' ? p.paths.repo('demo') : p.common;
    const elsewhere = `${p.root}-elsewhere`;
    t.after(() => rm(elsewhere, { recursive: true, force: true }));
    await rename(place, elsewhere);
    await symlink(elsewhere, place);
    const { root, branch } = await p.prepare('j_next');
    assert.equal(git(root, ['status', '--short', '--branch']), `## ${branch}`);
    const left = await pathExists(p.made);
    assert.equal(left, false);
  });

  it(`leaves nothing of a checkout of ${kind} that git cannot make`, async t => {
    const p = await projectOf(t, kind);
    if (!p) {
      return;
    }
    const context = createWorkspaceContext(p.deps);
    const worktree = join(p.paths.worktree('demo'), 'j_next');
    await mkdir(join(worktree, '..'), { recursive: true });
    const repoDir = kind === 'a clone' ? p.paths.repo('demo') : p.root;
    context.gitDirs.set(repoDir, p.common);
    await assert.rejects(
      addCheckout(context, { repoDir, commonDir: p.common, worktree }, [
        '--detach',
        worktree,
        'no-such-commit',
      ]),
      /invalid reference: no-such-commit/
    );
    const names = await readdir(p.list);
    assert.deepEqual(names, ['j_first']);
    for (const path of [p.made, worktree]) {
      const left = await pathExists(path);
      assert.equal(left, false);
    }
  });

  for (const [when, named] of /** @type {const} */ ([
    ['before', false],
    ['after', true],
  ])) {
    it(`makes a checkout of ${kind} again if its start was cut off ${when} its entry got a name`, async t => {
      const p = await projectOf(t, kind);
      if (!p) {
        return;
      }
      const root = await cutOff(p, named);
      const { branch, created } = await p.prepare('j_next');
      assert.ok(created);
      assert.equal(
        git(root, ['status', '--short', '--branch']),
        `## ${branch}`
      );
      const { mode } = await lstat(root);
      assert.equal(mode & 0o7777, 0o2770);
      const left = await pathExists(p.made);
      assert.equal(left, false);
    });

    it(`cleans up a checkout of ${kind} whose start was cut off ${when} its entry got a name`, async t => {
      const p = await projectOf(t, kind);
      if (!p) {
        return;
      }
      const root = await cutOff(p, named);
      await clean(t, p, kind === 'a clone' ? [] : [p.project]);
      for (const path of [root, p.made, join(p.list, 'j_next')]) {
        const left = await pathExists(path);
        assert.equal(left, false, path);
      }
    });
  }

  it(`keeps a checkout of ${kind} that a job had, whatever is in the list`, async t => {
    const p = await projectOf(t, kind);
    if (!p) {
      return;
    }
    const root = await cutOff(p, false);
    await chmod(root, 0o2770);
    await assert.rejects(p.prepare('j_next'), /not a git repository/);
    await clean(t, p, kind === 'a clone' ? [] : [p.project]);
    const names = await readdir(root);
    assert.ok(names.includes('left'));
  });

  it(`keeps the files where a new checkout of ${kind} belongs`, async t => {
    const p = await projectOf(t, kind);
    if (!p) {
      return;
    }
    const { root } = await p.prepare('j_next');
    await rm(join(root, '.git'));
    await assert.rejects(p.prepare('j_next'), error => {
      const said = `git worktree failed: fatal: '${root}' already exists`;
      assert.equal(/** @type {Error} */ (error).message, said);
      return true;
    });
    const names = await readdir(root);
    assert.equal(names.length, FILES.length + 1);
    const { mode } = await lstat(root);
    assert.equal(mode & 0o7777, 0o2770);
  });
}

for (const [what, use] of Object.entries({
  'has checked out': () => {},
  rebases: (/** @type {string} */ at) => {
    git(at, ['commit', '-qm', 'one', '--allow-empty']);
    git(at, ['commit', '-qm', 'two', '--allow-empty']);
    git(at, [
      '-c',
      'sequence.editor=sed -i s/pick/edit/',
      'rebase',
      '-qi',
      'HEAD~2',
    ]);
  },
  bisects: (/** @type {string} */ at) => {
    git(at, ['commit', '-qm', 'one', '--allow-empty']);
    git(at, ['commit', '-qm', 'two', '--allow-empty']);
    git(at, ['bisect', 'start', 'HEAD', 'HEAD~2']);
  },
})) {
  it(`refuses a branch that another checkout ${what}, as git does`, async t => {
    const p = await projectOf(t, 'a project folder');
    if (!p) {
      return;
    }
    const other = join(p.home, 'other');
    git(p.root, ['worktree', 'add', '-q', '-b', 'vespiary/j_next', other]);
    use(other);
    await assert.rejects(p.prepare('j_next'), error => {
      const { message } = /** @type {Error} */ (error);
      const said = `fatal: 'vespiary/j_next' is already used by worktree at '${other}'`;
      assert.ok(message.endsWith(said), message);
      return true;
    });
    git(p.root, ['worktree', 'remove', '--force', other]);
    const { branch } = await p.prepare('j_next');
    assert.equal(branch, 'vespiary/j_next');
  });
}

it('needs no more than the list and what jobs share in the folder of an owner', async t => {
  const p = await projectOf(t, 'a project folder');
  if (!p) {
    return;
  }
  await chmod(p.common, 0o555);
  const { branch } = await p
    .prepare('j_next')
    .finally(() => chmod(p.common, 0o755));
  assert.equal(branch, 'vespiary/j_next');
});

/**
 * What can have the name of a new entry in the list. Each says which file in it
 * has to stay, or where that is if a link leads there.
 *
 * @type {Record<string, (p: Repository, place: string) => Promise<string>>}
 */
const IN_THE_WAY = {
  'a locked folder': async (_, place) => {
    await mkdir(place);
    await writeFile(join(place, 'locked'), 'of a job\n');
    return 'locked';
  },
  'a link to a folder of the owner': async (p, place) => {
    await symlink(join(p.common, 'modules/kept'), place);
    return join(p.common, 'modules/kept/file');
  },
  "the entry of the owner's own checkout": async (p, place) => {
    const other = join(p.home, 'other');
    git(p.root, ['worktree', 'add', '-q', '-b', 'other', other]);
    await writeFile(join(other, 'staged-there'), '');
    git(other, ['add', 'staged-there']);
    await rename(join(p.list, 'other'), place);
    return 'index';
  },
};

for (const [what, put] of Object.entries(IN_THE_WAY)) {
  it(`starts a fix although ${what} has the name of its entry, and keeps that`, async t => {
    const p = await projectOf(t, 'a project folder');
    if (!p) {
      return;
    }
    const place = join(p.list, 'j_next');
    const name = await put(p, place);
    const before = await readFile(resolve(place, name));
    const { branch, created } = await p.prepare('j_next', {
      metadata: { fixOf: 'j_first', fixBranch: 'vespiary/j_first' },
    });
    assert.ok(created);
    assert.equal(branch, 'vespiary/j_next');
    const names = await readdir(p.list);
    const aside = names.find(entry => /^j_next-[-\da-f]{36}$/.test(entry));
    const after = await readFile(resolve(p.list, String(aside), name));
    assert.deepEqual(after, before);
  });
}

it('leaves an entry of the owner so that git can repair it', async t => {
  const p = await projectOf(t, 'a project folder');
  if (!p) {
    return;
  }
  const move = IN_THE_WAY["the entry of the owner's own checkout"];
  await move(p, join(p.list, 'j_next'));
  await p.prepare('j_next');
  // The next start of the project drops entries whose checkout is gone.
  await p.prepare('j_later');
  git(p.root, ['worktree', 'repair']);
  const status = git(join(p.home, 'other'), ['status', '--short']);
  assert.equal(status, 'A  staged-there');
});

it('puts nothing among the files of a snapshot while git fills a checkout', async t => {
  const h = await jailHome(t);
  if (!h) {
    return;
  }
  const project = /** @type {typeof h.project} */ ({
    ...h.project,
    id: 'p_files',
    name: 'files',
    sourceKind: 'sftp',
    source: 'sftp://host.example/files',
  });
  const repo = h.paths.repo('files');
  await mkdir(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main', '.']);
  await writeFile(join(repo, 'page'), 'of the server\n');
  git(repo, ['add', 'page']);
  git(repo, ['commit', '-qm', 'snapshot']);
  // A pull stages all files there and does not wait for starts.
  const bwrap = join(h.home, 'bwrap');
  const seen = join(h.home, 'seen');
  await writeFile(
    bwrap,
    `#!/bin/sh
case "$*" in *'worktree add'*) ls -A '${repo}' >'${seen}' ;; esac
exec bwrap "$@"
`,
    { mode: 0o700 }
  );
  useJail(h.paths, bwrap);
  await h.manager.prepare(jailJob('j_next'), project);
  const names = await readFile(seen, 'utf8');
  assert.deepEqual(names.trim().split('\n'), ['.git', 'page']);
});
