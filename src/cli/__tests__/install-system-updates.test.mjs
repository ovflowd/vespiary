import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  realpath,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { SYSTEM_UPDATE_FILES } from '#updates/constants.mjs';
import { SYSTEM_UPDATE_INSTALLED_FILES } from '#updates/system-install.mjs';

import {
  assertRootLinks,
  assertRootOwned,
  findNode,
  resolveHome,
} from '../commands/install-system-updates.mjs';
import { cli, tempDir } from './fixtures/cli.mjs';

const ROOT = process.getuid?.() === 0;
const ME = userInfo();

describe('install system-updates', () => {
  /** @type {string} */
  let dir;
  /** @type {() => Promise<void>} */
  let cleanup;

  before(async () => {
    const made = await tempDir();
    cleanup = made.cleanup;
    dir = await realpath(made.dir);
  });

  after(async () => {
    await cleanup();
  });

  it('runs the helper only with a binary root alone may replace', async () => {
    const root = await stat('/');
    if (root.uid === 0 && (root.mode & 0o022) === 0) {
      await assert.doesNotReject(assertRootOwned('/'));
    } else {
      await assert.rejects(assertRootOwned('/'), /is not root's alone/);
    }
  });

  it('hands the helper the node on PATH, links unresolved, when it is the one running', async () => {
    const bin = join(dir, 'bin');
    await mkdir(bin);
    await symlink(process.execPath, join(bin, 'node'));
    const running = await realpath(process.execPath);

    const found = await findNode(undefined, { PATH: bin });
    assert.deepEqual(found, { node: running, nodeLink: join(bin, 'node') });

    const first = await findNode(undefined, {
      PATH: `${dirname(running)}:${bin}`,
    });
    assert.deepEqual(first, found, 'also behind the folder of the binary');

    const other = join(dir, 'other');
    await mkdir(other);
    await writeFile(join(other, 'node'), '');
    await chmod(join(other, 'node'), 0o755);
    const elsewhere = await findNode(undefined, { PATH: other });
    assert.deepEqual(elsewhere, { node: running, nodeLink: running });

    const given = await findNode(join(bin, 'node'), { PATH: other });
    assert.deepEqual(given, { node: running, nodeLink: join(bin, 'node') });

    const real = await findNode(running, { PATH: bin });
    assert.deepEqual(
      real,
      { node: running, nodeLink: join(bin, 'node') },
      '--node naming the binary itself still finds the link to switch'
    );
  });

  it('refuses a link to the helper’s Node.js that someone else could repoint', async () => {
    await assert.doesNotReject(assertRootLinks('/'));

    if (ROOT) {
      return;
    }

    const links = join(dir, 'links');
    await mkdir(links);
    await symlink(process.execPath, join(links, 'node'));
    await assert.rejects(
      assertRootLinks(join(links, 'node')),
      /is not root's alone, so root must not run/
    );
  });

  it('stores the data folder with its links resolved, and only its user’s', async () => {
    const home = join(dir, 'home');
    const linked = join(dir, 'linked');
    await mkdir(home);
    await symlink(home, linked);

    const resolved = await resolveHome(linked, {
      user: ME.username,
      uid: ME.uid,
    });
    assert.equal(resolved, home);

    await assert.rejects(
      resolveHome(join(dir, 'missing'), { user: ME.username, uid: ME.uid }),
      /does not exist/
    );
    await assert.rejects(
      resolveHome(home, { user: 'someone', uid: ME.uid + 1 }),
      /is not a directory someone owns/
    );
  });

  describe('as a user other than root', { skip: ROOT }, () => {
    it('rejects a helper binary under a user-owned directory', async () => {
      await assert.rejects(assertRootOwned(dir), /is not root's alone/);
    });

    it('refuses to install or remove anything', async () => {
      for (const args of [[], ['--remove']]) {
        const result = await cli(['install', 'system-updates', ...args]);
        assert.notEqual(result.code, 0, args.join(' '));
        assert.match(result.stderr, /run it with sudo, or pass --print/);
      }
    });

    it('prints what an install writes, for this user and data folder', async () => {
      const result = await cli([
        'install',
        'system-updates',
        '--print',
        '--json',
        '--user',
        ME.username,
        '--vespiary-home',
        dir,
        '--node',
        process.execPath,
      ]);
      assert.equal(result.code, 0, result.stderr);
      const plan = result.json();
      const paths = new Set(
        plan.files.map((/** @type {any} */ file) => file.path)
      );
      assert.ok(paths.has(SYSTEM_UPDATE_FILES.polkit));
      const config = plan.files.find(
        (/** @type {any} */ file) => file.path === SYSTEM_UPDATE_FILES.config
      );
      assert.equal(
        JSON.parse(config.content).request,
        join(dir, 'system-update/request.json')
      );
      assert.equal(JSON.parse(config.content).node, process.execPath);
      assert.ok(paths.has(SYSTEM_UPDATE_FILES.keyring));
      assert.ok(paths.has(SYSTEM_UPDATE_FILES.helperNode));
    });

    it('with --remove, only prints what it takes out', async () => {
      const result = await cli([
        'install',
        'system-updates',
        '--remove',
        '--print',
        '--json',
      ]);
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(result.json(), {
        remove: [...SYSTEM_UPDATE_INSTALLED_FILES],
      });

      const text = await cli([
        'install',
        'system-updates',
        '--remove',
        '--print',
      ]);
      const [mask, rule, forget, unit] = text.stdout.split('\n');
      assert.match(mask ?? '', /^empty .*vespiary-system-update\.service,/);
      assert.match(rule ?? '', /^remove \/etc\/polkit-1\/rules\.d\//);
      assert.equal(forget, 'systemctl try-restart polkit.service');
      assert.match(unit ?? '', /^remove .*vespiary-system-update\.service$/);
      assert.match(text.stdout, /^systemctl daemon-reload$/m);
      assert.doesNotMatch(text.stdout, /removed/);
    });
  });
});
