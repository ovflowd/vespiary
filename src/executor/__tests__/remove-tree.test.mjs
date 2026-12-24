import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs, {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

import { createPaths } from '#core/paths.mjs';
import { swapFolders } from '#test/swapped-folders.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { cleanup } from '../cleanup.mjs';
import { ACCOUNT_DIR } from '../constants.mjs';
import { jobsRunAs } from '../git-jail-fixed.mjs';
import { removeTree } from '../remove-tree.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { ExecutorRuntime, TrackedJob } from '../types.d.ts' */

const execFileAsync = promisify(execFile);
const LINUX = process.platform === 'linux';
const ROOT = process.getuid?.() === 0;

/** What is said about files of another user. */
const BY_HAND =
  '. While no job runs, the owner must remove that whole folder, never a part of it by its own path: a job can lead that elsewhere. If the empty folder itself stays, the janitor takes it';

/** What a deletion must never touch. */
const KEPT = ['accounts', join('accounts', 'login'), 'key'];

/**
 * A home with files of the daemon next to a tree to delete.
 *
 * @param {string} home - An empty directory
 * @returns {Promise<{ kept: string, tree: string }>} The daemon's folder and
 * where the tree goes
 */
const setUp = async home => {
  const kept = join(home, 'kept');
  await mkdir(join(kept, 'accounts'), { recursive: true });
  await writeFile(join(kept, 'accounts', 'login'), 'daemon only');
  await writeFile(join(kept, 'key'), 'daemon only');

  return { kept, tree: join(home, 'tree') };
};

/**
 * Checks that the daemon's folder is complete.
 *
 * @param {string} kept - The folder
 * @returns {Promise<void>}
 */
const untouched = async kept => {
  const names = await readdir(kept, { recursive: true });
  assert.deepEqual(names.toSorted(), KEPT);
};

/**
 * Checks that nothing is at a path.
 *
 * @param {string} path - The path
 * @returns {Promise<void>}
 */
const gone = path => assert.rejects(lstat(path), { code: 'ENOENT' });

/** @param {string} folder - An open folder */
const hasNoKey = async folder => {
  const names = await readdir(folder);

  return !names.includes('key');
};

/**
 * Runs `before` ahead of every call of some file operations.
 *
 * @param {TestContext} t - Puts them back after the test
 * @param {('open' | 'opendir' | 'rmdir' | 'unlink')[]} names - The operations
 * @param {(path: string) => Promise<void>} before - Gets the path of the call
 * @returns {void}
 */
const beforeEachCall = (t, names, before) => {
  for (const name of names) {
    const original = /** @type {(...args: any[]) => Promise<any>} */ (fs[name]);
    t.mock.method(
      fs,
      name,
      async (
        /** @type {string | Buffer} */ path,
        /** @type {any[]} */ ...rest
      ) => {
        await before(String(path));

        return original(path, ...rest);
      }
    );
  }

  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
};

describe('removeTree', () => {
  it('leaves a folder that may not go', { skip: !LINUX }, async () => {
    await using home = await tempDirectory('vsp-remove-');
    const { kept } = await setUp(home.path);
    await removeTree(kept, { mayGo: hasNoKey });
    await untouched(kept);
    await removeTree(join(kept, 'accounts'), { mayGo: hasNoKey });
    await gone(join(kept, 'accounts'));
  });

  it(
    "keeps to a job's own files while another process turns its folders into links",
    { skip: !LINUX },
    async () => {
      await using home = await tempDirectory('vsp-remove-');
      const { kept } = await setUp(home.path);
      const paths = createPaths(home.path);
      const runtime = /** @type {ExecutorRuntime} */ (
        /** @type {unknown} */ ({
          paths,
          log: { warn() {} },
          release() {},
        })
      );

      for (let round = 0; round < 5; round++) {
        const id = `job_${round}`;
        const { dir, scratch } = paths.job(id);
        const item = /** @type {TrackedJob} */ (
          /** @type {unknown} */ ({
            id,
            state: { secretFiles: [], lentLogin: {}, job: { kind: 'task' } },
          })
        );
        {
          await using _scratch = await swapFolders(scratch, kept);
          await using _account = await swapFolders(
            join(dir, ACCOUNT_DIR),
            kept
          );
          await cleanup(runtime, item);
        }
        await untouched(kept);
      }
    }
  );

  for (const step of /** @type {const} */ ([
    'open',
    'opendir',
    'rmdir',
    'unlink',
  ])) {
    it(
      `never leaves the tree when a folder becomes a link before ${step}`,
      { skip: !LINUX },
      async t => {
        await using home = await tempDirectory('vsp-remove-');
        const { kept, tree } = await setUp(home.path);
        const folder = join(tree, 'folder');
        await mkdir(join(folder, 'accounts'), { recursive: true });
        await writeFile(join(folder, 'accounts', 'login'), '');
        await writeFile(join(folder, 'key'), '');
        let calls = 0;
        let swapped = false;
        beforeEachCall(t, [step], async path => {
          calls += 1;
          // The second listing is the folder's, after it was opened.
          const next =
            step === 'opendir' ? calls === 2 : path.endsWith('/folder');
          if (next && !swapped) {
            swapped = true;
            await rename(folder, join(tree, 'moved'));
            await symlink(kept, folder);
          }
        });

        await removeTree(tree);

        assert.ok(swapped);
        await untouched(kept);
        await gone(tree);
      }
    );
  }

  it('deletes links at every level and nothing behind them', async () => {
    await using home = await tempDirectory('vsp-remove-');
    const { kept, tree } = await setUp(home.path);
    await symlink(kept, tree);
    await removeTree(tree);
    await gone(tree);

    await mkdir(join(tree, 'a', 'b'), { recursive: true });
    for (const dir of [tree, join(tree, 'a'), join(tree, 'a', 'b')]) {
      await symlink(kept, join(dir, 'folder'));
      await symlink(join(kept, 'key'), join(dir, 'file'));
      await symlink(join(home.path, 'missing'), join(dir, 'dangling'));
    }
    await removeTree(tree);
    await gone(tree);
    await untouched(kept);
  });

  it(
    'refuses a link in place of the folder a tree is in',
    { skip: !LINUX },
    async () => {
      await using home = await tempDirectory('vsp-remove-');
      const { kept } = await setUp(home.path);
      await symlink(kept, join(home.path, 'job'));
      await assert.rejects(removeTree(join(home.path, 'job', 'accounts')), {
        code: 'ENOTDIR',
      });
      await untouched(kept);
    }
  );

  it('deletes an ordinary tree, whatever its files are called', async () => {
    await using home = await tempDirectory('vsp-remove-');
    const { tree } = await setUp(home.path);
    await mkdir(join(tree, 'many'), { recursive: true });
    await mkdir(join(tree, 'empty'));
    await mkdir(join(tree, '.hidden', 'nested'), { recursive: true });
    await writeFile(join(tree, '.hidden', 'nested', 'x'.repeat(255)), '');
    await writeFile(join(tree, 'read-only'), '', { mode: 0o400 });
    if (LINUX) {
      await writeFile(
        Buffer.concat([Buffer.from(`${tree}/`), Buffer.from([0x66, 0xff])]),
        ''
      );
      await execFileAsync('mkfifo', [join(tree, 'pipe')]);
    }
    for (let n = 0; n < 1000; n++) {
      await writeFile(join(tree, 'many', String(n)), '');
    }

    await removeTree(tree);
    await gone(tree);
  });

  it('deletes a file, and takes a missing tree for deleted', async () => {
    await using home = await tempDirectory('vsp-remove-');
    const { kept, tree } = await setUp(home.path);
    await writeFile(tree, '');
    await removeTree(tree);
    await gone(tree);
    await removeTree(tree);
    await removeTree(join(tree, 'below', 'nothing'));
    await untouched(kept);
  });

  it(
    'deletes a tree deeper than a path can be long',
    { skip: !LINUX },
    async () => {
      await using home = await tempDirectory('vsp-remove-');
      const { tree } = await setUp(home.path);
      await mkdir(tree);
      let dir = await open(tree);
      for (let level = 0; level < 300; level++) {
        const base = `/proc/self/fd/${dir.fd}`;
        const below = join(base, 'x'.repeat(100));
        await writeFile(join(base, 'file'), '');
        await mkdir(below);
        const next = await open(below);
        await dir.close();
        dir = next;
      }
      await dir.close();
      const before = await readdir('/proc/self/fd');
      await removeTree(tree);
      await gone(tree);
      const after = await readdir('/proc/self/fd');
      assert.ok(after.length <= before.length);
    }
  );

  it(
    'deletes all of a deep tree but the one file that has to stay',
    { skip: !LINUX },
    async t => {
      await using home = await tempDirectory('vsp-remove-');
      const { tree } = await setUp(home.path);
      await mkdir(join(tree, ...Array.from({ length: 80 }, () => 'deep')), {
        recursive: true,
      });
      await writeFile(join(tree, 'stays'), '');
      beforeEachCall(t, ['unlink'], async path => {
        if (path.endsWith('/stays')) {
          throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
        }
      });

      await assert.rejects(removeTree(tree), {
        code: 'E_CONFLICT',
        message: /could not delete all of \S+tree: EPERM, /,
      });
      const left = await readdir(tree);
      assert.deepEqual(left, ['stays']);
    }
  );

  it(
    'leads nobody out of the tree who deletes what it names',
    { skip: !LINUX },
    async t => {
      await using home = await tempDirectory('vsp-remove-');
      const { kept, tree } = await setUp(home.path);
      await mkdir(join(tree, 'a'), { recursive: true });
      await writeFile(join(tree, 'a', 'key'), '');
      beforeEachCall(t, ['unlink'], async path => {
        if (path.endsWith('/key')) {
          throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
        }
      });
      const said = await removeTree(tree).catch(String);
      const [, named] =
        /could not delete (?:all of )?(\S+): /.exec(String(said)) ?? [];
      // A job can do this at any time.
      await rename(join(tree, 'a'), join(tree, 'b'));
      await symlink(kept, join(tree, 'a'));
      await execFileAsync('rm', ['-rf', named]);
      await untouched(kept);
      await gone(tree);
    }
  );

  for (const [where, mode, advice] of /** @type {const} */ ([
    ['a folder that jobs can change', 0o770, ''],
    ['one that keeps what is there, as a shared Git folder', 0o1770, BY_HAND],
  ])) {
    it(
      `says how to delete the tree by hand only where that is safe: in ${where}`,
      { skip: !LINUX },
      async t => {
        await using home = await tempDirectory('vsp-remove-');
        const { tree } = await setUp(home.path);
        await mkdir(tree);
        await writeFile(join(tree, 'stays'), '');
        await chmod(home.path, mode);
        beforeEachCall(t, ['unlink'], async path => {
          if (path.endsWith('/stays')) {
            throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
          }
        });
        await assert.rejects(removeTree(tree), {
          message: `could not delete all of ${tree}: EPERM, the daemon's user may not${advice}`,
        });
      }
    );
  }

  for (const [what, name] of /** @type {const} */ ([
    ['in quotes', 'history- ~ ; id #'],
    ['as data, with nothing to do about it', 'history- `id` $(id)'],
  ])) {
    it(`names a folder that a job named ${what}`, { skip: !LINUX }, async t => {
      await using home = await tempDirectory('vsp-remove-');
      await setUp(home.path);
      const tree = join(home.path, name);
      await mkdir(tree);
      await writeFile(join(tree, 'stays'), '');
      await chmod(home.path, 0o1770);
      beforeEachCall(t, ['unlink'], async path => {
        if (path.endsWith('/stays')) {
          throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
        }
      });
      const said =
        what === 'in quotes'
          ? `'${tree}': EPERM, the daemon's user may not${BY_HAND}`
          : `"${tree.replaceAll('`', String.raw`\u0060`).replace('$', () => String.raw`\u0024`)}": EPERM, the daemon's user may not`;
      await assert.rejects(removeTree(tree), {
        message: `could not delete all of ${said}`,
      });
    });
  }

  it(
    'closes what it opened and goes on later when descriptors run out',
    { skip: !LINUX },
    async t => {
      await using home = await tempDirectory('vsp-remove-');
      const { tree } = await setUp(home.path);
      await mkdir(join(tree, 'a', 'b', 'c'), { recursive: true });
      await writeFile(join(tree, 'a', 'b', 'file'), '');
      await writeFile(join(tree, 'file'), '');
      let full = true;
      beforeEachCall(t, ['open'], async path => {
        if (full && path.endsWith('/b')) {
          throw Object.assign(new Error('too many open files'), {
            code: 'EMFILE',
          });
        }
      });
      const before = await readdir('/proc/self/fd');

      await assert.rejects(removeTree(tree), {
        message: `could not delete all of ${tree}: EMFILE`,
      });

      const after = await readdir('/proc/self/fd');
      assert.ok(after.length <= before.length);
      const left = await readdir(tree);
      assert.deepEqual(left, ['a']);
      full = false;
      await removeTree(tree);
      await gone(tree);
    }
  );

  it('deletes own folders without permissions', { skip: !LINUX }, async () => {
    await using home = await tempDirectory('vsp-remove-');
    const { tree } = await setUp(home.path);
    for (const [name, mode] of /** @type {const} */ ([
      ['closed', 0],
      ['read-only', 0o500],
      ['unlisted', 0o300],
    ])) {
      await mkdir(join(tree, name, 'nested'), { recursive: true });
      await writeFile(join(tree, name, 'nested', 'file'), '');
      await chmod(join(tree, name, 'nested'), mode);
      await chmod(join(tree, name), mode);
    }

    await removeTree(tree);
    await gone(tree);
  });

  it(
    "deletes what it may around another user's folder, and says who can do the rest",
    { skip: !LINUX || ROOT },
    async t => {
      await using home = await tempDirectory('vsp-remove-');
      const { tree } = await setUp(home.path);
      const foreign = join(tree, 'foreign');
      await mkdir(join(foreign, 'open'), { recursive: true });
      await writeFile(join(foreign, 'open', 'large'), '');
      await writeFile(join(foreign, 'file'), '');
      await mkdir(join(tree, 'own'));
      await writeFile(join(tree, 'own', 'file'), '');
      await chmod(foreign, 0o500);
      t.mock.method(/** @type {any} */ (process), 'getuid', () => -1);

      await assert.rejects(removeTree(tree), error => {
        assert.ok(error instanceof Error);
        assert.match(
          error.message,
          /While no job runs, the owner must remove that/
        );
        assert.doesNotMatch(error.message, /foreign|root/);
        return true;
      });

      const left = await readdir(tree, { recursive: true });
      assert.deepEqual(left.toSorted(), [
        'foreign',
        'foreign/file',
        'foreign/open',
      ]);
      await chmod(foreign, 0o700);
    }
  );

  it(
    'gives up on a folder that never stays empty',
    { skip: !LINUX },
    async t => {
      await using home = await tempDirectory('vsp-remove-');
      const { tree } = await setUp(home.path);
      await mkdir(join(tree, 'busy'), { recursive: true });
      await writeFile(join(tree, 'busy', 'first'), '');
      await writeFile(join(tree, 'other'), '');
      let writes = 0;
      beforeEachCall(t, ['rmdir'], async path => {
        if (path.endsWith('/busy')) {
          writes += 1;
          await writeFile(join(tree, 'busy', String(writes)), '');
        }
      });

      await assert.rejects(removeTree(tree), {
        code: 'E_CONFLICT',
        message: /tree: a process keeps writing to it/,
      });
      assert.ok(writes < 20);
      const left = await readdir(tree);
      assert.deepEqual(left, ['busy']);
    }
  );

  it('ends when its time is up', { skip: !LINUX }, async t => {
    await using home = await tempDirectory('vsp-remove-');
    const { kept, tree } = await setUp(home.path);
    await mkdir(join(tree, 'a'), { recursive: true });
    await writeFile(join(tree, 'a', '0'), '');
    // Every folder gets another one below it, for ever.
    beforeEachCall(t, ['opendir'], async path => {
      await mkdir(join(path, 'more', 'more'), { recursive: true });
    });

    await assert.rejects(removeTree(tree, { timeoutMs: 200 }), {
      code: 'E_CONFLICT',
      message: /in time: a process may still write to it/,
    });
    await untouched(kept);
  });

  it('is a plain recursive delete where there is no second user', async t => {
    await using home = await tempDirectory('vsp-remove-');
    const { kept, tree } = await setUp(home.path);
    await mkdir(join(tree, 'a'), { recursive: true });
    await symlink(kept, join(tree, 'a', 'link'));
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    t.after(() =>
      Object.defineProperty(
        process,
        'platform',
        /** @type {PropertyDescriptor} */ (platform)
      )
    );
    await removeTree(tree);
    await removeTree(tree);
    await gone(tree);
    await untouched(kept);
    const key = await readFile(join(kept, 'key'), 'utf8');
    assert.equal(key, 'daemon only');
  });
});

it(
  'names the user of jobs if they have one, whoever seems to own what is left',
  { skip: !LINUX },
  async t => {
    jobsRunAs(4242);
    await using home = await tempDirectory('vsp-remove-');
    const { tree } = await setUp(home.path);
    await mkdir(tree);
    await writeFile(join(tree, 'stays'), '');
    beforeEachCall(t, ['unlink'], async path => {
      if (path.endsWith('/stays')) {
        throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
      }
    });
    await assert.rejects(removeTree(tree), {
      message:
        /While no job runs, the owner must remove that whole folder, never/,
    });
  }
);
