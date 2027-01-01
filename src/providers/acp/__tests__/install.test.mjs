import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import { logLines } from '#test/acp.mjs';
import { SYSTEM_PATH } from '#test/constants.mjs';

import {
  ADAPTER_MANIFEST,
  ADAPTER_PACKAGE,
  ADAPTER_VERSION,
} from '../constants.mjs';
import {
  adapterFolder,
  installAdapter,
  installedAdapter,
  removeAdapters,
} from '../install.mjs';

/** @import { runCommand } from '#core/process.mjs' */

/**
 * Stands in for `npm ci`: lays out the package the lockfile names.
 *
 * @param {string} version - The version it lays out
 * @param {any[]} calls - Gets each call
 * @returns {typeof runCommand} The fake
 */
const fakeNpm =
  (version, calls = []) =>
  async (command, args, options = {}) => {
    calls.push({ command, args, options });
    const pack = join(String(options.cwd), 'node_modules', ADAPTER_PACKAGE);
    await mkdir(join(pack, 'dist'), { recursive: true });
    await writeFile(join(pack, 'package.json'), JSON.stringify({ version }));
    await writeFile(join(pack, 'dist', 'index.js'), '');

    return { code: 0, stdout: '', stderr: '', timeoutMs: 0 };
  };

describe('installing the ACP adapter', () => {
  it('pins one exact version, which the lockfile proves', async () => {
    const text = await readFile(
      join(ADAPTER_MANIFEST, 'package-lock.json'),
      'utf8'
    );
    const { packages } = JSON.parse(text);
    const root = await readFile(
      new URL('../../../../package.json', import.meta.url),
      'utf8'
    );

    assert.match(ADAPTER_VERSION, /^\d+\.\d+\.\d+$/);
    assert.equal(
      packages[`node_modules/${ADAPTER_PACKAGE}`].version,
      ADAPTER_VERSION
    );
    for (const [path, entry] of Object.entries(packages)) {
      if (path) {
        assert.match(entry.resolved, /^https:\/\/registry\.npmjs\.org\//);
        assert.match(entry.integrity, /^sha512-/, path);
        assert.ok(!entry.hasInstallScript, path);
      }
    }
    assert.ok(!root.includes(ADAPTER_PACKAGE), 'not a dependency');
  });

  it('runs npm ci without scripts or the bundled CLI', async () => {
    await using home = await mkdtempDisposable(join(tmpdir(), 'acp-home-'));
    /** @type {any[]} */
    const calls = [];
    const before = await installedAdapter(home.path);
    const entry = await installAdapter(home.path, {
      env: { PATH: SYSTEM_PATH },
      run: fakeNpm(ADAPTER_VERSION, calls),
    });
    const after = await installedAdapter(home.path);

    assert.equal(before, null);
    assert.equal(after, entry);
    assert.equal(calls[0].command, 'npm');
    assert.deepEqual(calls[0].args, [
      'ci',
      '--omit=optional',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
    ]);
    const folder = await stat(adapterFolder(home.path));
    assert.equal(folder.mode & 0o777, 0o755);
    const lock = await readFile(
      join(adapterFolder(home.path), 'package-lock.json'),
      'utf8'
    );
    assert.ok(lock.includes(ADAPTER_PACKAGE));
    const versions = await readdir(dirname(adapterFolder(home.path)));
    assert.deepEqual(versions, [ADAPTER_VERSION], 'nothing staged stays');
  });

  it('makes a home that is not there yet for its owner alone', async t => {
    const umask = process.umask(0o022);
    t.after(() => process.umask(umask));
    await using folder = await mkdtempDisposable(join(tmpdir(), 'acp-home-'));
    const home = join(folder.path, 'new');

    await installAdapter(home, { env: {}, run: fakeNpm(ADAPTER_VERSION) });

    const made = await stat(home);
    const adapters = await stat(join(home, 'acp'));
    assert.equal(made.mode & 0o777, 0o700);
    assert.equal(adapters.mode & 0o777, 0o755);
  });

  it('takes no other version, and nothing others can change', async () => {
    await using home = await mkdtempDisposable(join(tmpdir(), 'acp-home-'));
    const other = installAdapter(home.path, {
      env: {},
      run: fakeNpm('0.0.1'),
    });

    await assert.rejects(other, /no usable/);
    const old = await installedAdapter(home.path);
    assert.equal(old, null);

    const entry = await installAdapter(home.path, {
      env: {},
      run: fakeNpm(ADAPTER_VERSION),
    });
    await chmod(entry, 0o666);
    const open = await installedAdapter(home.path);
    assert.equal(open, null);
  });

  it('leaves nothing when npm fails, and removes what it installed', async () => {
    await using home = await mkdtempDisposable(join(tmpdir(), 'acp-home-'));
    const failed = installAdapter(home.path, {
      env: {},
      run: async () => ({
        code: 1,
        stdout: '',
        stderr: 'no network',
        timeoutMs: 0,
      }),
    });

    await assert.rejects(failed, /no network/);
    const staged = await readdir(dirname(adapterFolder(home.path)));
    assert.deepEqual(staged, []);

    await installAdapter(home.path, {
      env: {},
      run: fakeNpm(ADAPTER_VERSION),
    });
    await removeAdapters(home.path);
    const gone = await installedAdapter(home.path);
    const left = await logLines(join(adapterFolder(home.path), 'package.json'));
    assert.equal(gone, null);
    assert.deepEqual(left, []);
  });
});
