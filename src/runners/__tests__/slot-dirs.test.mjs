import assert from 'node:assert/strict';
import {
  chmod,
  chown,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { assertAccessible } from '#runners/__tests__/paths.mjs';
import { createSlotHost } from '#test/slot-host.mjs';

import { renderResetScript } from '../claude/units.mjs';
import { githubInstallOptions, githubManifest } from '../github/install.mjs';
import { renderSlotCleanup } from '../github/slot-scripts.mjs';
import { installManifest, installOptions } from '../install-options.mjs';

/** @import { SlotHost } from '#test/types.d.ts' */

/**
 * What root resets: the script and its arguments after a session, and the
 * directories below the runners' root that the slot's user owns.
 *
 * @typedef {object} ResetSlot
 * @property {string} kind - What it is called
 * @property {() => string} script - Renders its reset
 * @property {string[]} args - The arguments after a session
 * @property {string} home - Its home
 * @property {string} work - Its work directory
 * @property {string} skeleton - What its home is filled from
 * @property {string[]} needs - Directories the install makes
 */

/** @type {string} */
let dir;
/** @type {string} */
let root;
/** @type {SlotHost} */
let host;

const vespiaryHome = '/srv/vespiary';

/** @type {ResetSlot} */
const claude = {
  kind: 'a Claude slot',
  script: () =>
    renderResetScript(
      installManifest(installOptions({ instances: 1, root, vespiaryHome })),
      'vespiary'
    ),
  args: ['1', 'post'],
  home: 'home/1',
  work: 'work/1',
  skeleton: 'skel',
  needs: ['orders', 'config/slot-1', 'skel'],
};

/** @type {ResetSlot} */
const github = {
  kind: 'a GitHub slot',
  script: () =>
    renderSlotCleanup(
      githubManifest(
        githubInstallOptions(
          { maxSlots: 1, arch: 'x64', docker: 'rootless', root, vespiaryHome },
          null
        ),
        null
      )
    ),
  args: ['1'],
  home: 'ci/home/1',
  work: 'ci/slots/1',
  skeleton: 'ci/skel',
  needs: ['ci/state', 'ci/skel', 'ci/spool', 'ci/events/1'],
};

const LEFT = 'left-by-the-session';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vespiary-slot-dirs-'));
  root = join(dir, 'root');
  host = createSlotHost(dir);
});

afterEach(async () => {
  host.open();
  await rm(dir, { recursive: true, force: true });
});

/**
 * Lays a slot out as a session left it: files of its own, and an image
 * store of its rootless Docker.
 *
 * @param {ResetSlot} slot - The slot
 * @returns {Promise<void>}
 */
const leaveSession = async slot => {
  for (const name of [
    ...slot.needs,
    slot.work,
    join(slot.home, '.local/share/docker'),
  ]) {
    await mkdir(join(root, name), { recursive: true });
  }

  for (const name of [
    join(slot.home, LEFT),
    join(slot.home, '.local/share', LEFT),
    join(slot.home, '.local/share/docker/layer'),
    join(slot.work, LEFT),
  ]) {
    await writeFile(join(root, name), 'x');
  }

  await writeFile(join(root, slot.skeleton, '.profile'), 'skeleton\n');
};

/** @returns {Promise<void>} Once the daemon asks to keep the images */
const keepImages = () =>
  writeFile(join(root, 'config', 'slot-1', 'reset.env'), 'KEEP_IMAGES=1\n');

for (const slot of [claude, github]) {
  describe(`root in the directories of ${slot.kind}`, () => {
    beforeEach(() => leaveSession(slot));

    it('gives the next session an empty work directory and a home as new', async () => {
      const cache = join(root, slot.home, 'go', 'pkg', 'mod');

      // Tools leave directories closed to writing.
      await mkdir(cache, { recursive: true });
      await writeFile(join(cache, 'module'), 'x');
      await chmod(cache, 0o555);

      const result = host.run(slot.script(), slot.args);

      assert.equal(result.status, 0, result.stderr);
      const home = await readdir(join(root, slot.home));
      assert.deepEqual(home, ['.profile']);
      const work = await readdir(join(root, slot.work));
      assert.deepEqual(work, []);
    });

    it('fills the home with what only root can read in the skeleton too, and opens neither', async () => {
      const secret = join(root, slot.skeleton, '.netrc');

      await writeFile(secret, 'made-up');
      await chmod(join(root, slot.skeleton), 0o755);
      await chmod(secret, 0o000);

      const result = host.run(slot.script(), slot.args);

      assert.equal(result.status, 0, result.stderr);
      const home = join(root, slot.home);
      const text = await readFile(join(home, '.netrc'), 'utf8');
      assert.equal(text, 'made-up');

      for (const path of [home, join(home, '.netrc'), secret]) {
        const info = await stat(path);
        assert.equal(info.mode & 0o077, 0, path);
      }
    });

    it('works there only as the user, or deletes and makes a whole one', async () => {
      const elsewhere = join(dir, 'elsewhere');

      await mkdir(elsewhere);
      await writeFile(join(elsewhere, 'kept'), 'x');
      await symlink(elsewhere, join(root, slot.home, 'link'));

      const result = host.run(slot.script(), slot.args);
      const kept = await readdir(elsewhere);
      const own = [slot.home, slot.work].map(name => join(root, name));
      const asRoot = result.calls.filter(
        call =>
          call.startsWith('root ') && own.some(path => call.includes(path))
      );

      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(kept, ['kept']);
      assert.ok(asRoot.length > 0);

      for (const call of asRoot) {
        assert.match(call, /^root (?:rm -rf|install -d) /);
        assert.ok(!own.some(path => call.includes(`${path}/`)), call);
      }
    });

    // Modes do not bind root, which then stands for the slot's user too.
    it(
      'reaches nothing of its own through what a process of the slot puts there meanwhile',
      { skip: process.getuid?.() === 0 },
      async () => {
        const precious = host.onlyRoot('precious', 'x');
        const layer = host.onlyRoot('local/share/docker/precious', 'x');
        const beside = host.onlyRoot('local/share/precious', 'x');
        const home = join(root, slot.home);
        // Whenever the home is there.
        const act = `cd ${home} 2>/dev/null || exit 0
ln -sfn ${precious} .profile
[ -L .local ] || { /usr/bin/rm -rf .local && ln -s ${join(dirname(precious), 'local')} .local; }
`;
        /** @type {[string, () => Promise<void>][]} */
        const cases = [[act, async () => {}]];

        if (slot === claude) {
          // Images are kept only in real directories: after root looked.
          cases.push([`[ -n "$LOOKED" ] || exit 0\n${act}`, keepImages]);
        }

        for (const [survivor, prepare] of cases) {
          await leaveSession(slot);
          await prepare();
          host.survivor(survivor);
          host.run(slot.script(), slot.args);
          await rm(join(root, slot.home), { recursive: true });

          for (const path of [precious, layer, beside]) {
            await assertAccessible(path, true, path);
            const text = await readFile(path, 'utf8');
            assert.equal(text, 'x', path);
          }
        }
      }
    );
  });
}

describe('the cleanup record of a GitHub slot', () => {
  it("is readable through the state directory's group under the unit's umask", async () => {
    await leaveSession(github);

    // A group a new file does not get by itself, where the user has a second.
    const group =
      process.getgroups?.().find(gid => gid !== process.getgid?.()) ?? -1;
    // A sandbox may list a group that it does not let a file take.
    await chown(join(root, 'ci', 'state'), -1, group).catch(() => {});

    const umask = process.umask(0o077);
    let result;

    try {
      result = host.run(github.script(), github.args);
    } finally {
      process.umask(umask);
    }

    const record = await stat(join(root, 'ci', 'state', '1'));
    const parent = await stat(join(root, 'ci', 'state'));

    assert.equal(result.status, 0, result.stderr);
    assert.equal(record.mode & 0o777, 0o640);
    assert.equal(record.gid, parent.gid);
  });
});

describe('a GitHub slot whose home cannot be filled', () => {
  it('is recorded as failed, so that it takes no job', async () => {
    await leaveSession(github);
    await rm(join(root, github.skeleton), { recursive: true });

    const result = host.run(github.script(), github.args);
    const state = await readFile(join(root, 'ci', 'state', '1'), 'utf8');

    assert.equal(result.status, 1);
    assert.match(state, /^failed \d+ home$/m);
  });
});

describe('a Claude slot that keeps its images', () => {
  it('keeps only them, also beside directories closed to writing', async () => {
    const home = join(root, claude.home);

    await leaveSession(claude);
    await keepImages();
    await mkdir(join(home, 'closed'));
    await writeFile(join(home, 'closed', LEFT), 'x');
    await chmod(join(home, 'closed'), 0o555);

    const result = host.run(claude.script(), claude.args);

    assert.equal(result.status, 0, result.stderr);
    const left = await readdir(home);
    assert.deepEqual(left.toSorted(), ['.local', '.profile']);
    const shared = await readdir(join(home, '.local', 'share'));
    assert.deepEqual(shared, ['docker']);
    const layer = join(home, '.local', 'share', 'docker', 'layer');
    await assertAccessible(layer, true);
  });

  it('loses them with what its user could not delete', async () => {
    const home = join(root, claude.home);

    await leaveSession(claude);
    await keepImages();
    await writeFile(join(home, '.local', 'share', 'of-a-container'), 'x');

    const result = host.run(claude.script(), claude.args);

    assert.equal(result.status, 0, result.stderr);
    const left = await readdir(home);
    assert.deepEqual(left, ['.profile']);
  });
});
