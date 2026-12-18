import assert from 'node:assert/strict';
import { mkdir, realpath, symlink } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { SYSTEM_UPDATE_FILES } from '#updates/constants.mjs';
import { SYSTEM_UPDATE_INSTALLED_FILES } from '#updates/system-install.mjs';

import {
  assertRootOwned,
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
    await assert.doesNotReject(assertRootOwned('/'));

    if (ROOT) {
      return;
    }

    await assert.rejects(assertRootOwned(dir), /is not root's alone/);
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
      const paths = plan.files.map((/** @type {any} */ file) => file.path);
      assert.ok(paths.includes(SYSTEM_UPDATE_FILES.polkit));
      const config = plan.files.find(
        (/** @type {any} */ file) => file.path === SYSTEM_UPDATE_FILES.config
      );
      assert.equal(
        JSON.parse(config.content).request,
        join(dir, 'system-update/request.json')
      );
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
      assert.match(text.stdout, /^remove \/etc\/polkit-1\/rules\.d\//m);
      assert.match(text.stdout, /^systemctl daemon-reload$/m);
      assert.doesNotMatch(text.stdout, /removed/);
    });
  });
});
