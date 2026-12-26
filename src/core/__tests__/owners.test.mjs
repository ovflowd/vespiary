import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { isRootsAlone, othersOnTheWay, ownerOf } from '../owners.mjs';

/** @import { Entry } from '../owners.mjs' */

const uid = process.getuid?.() ?? 0;

/**
 * Where an entry is, and whose.
 *
 * @param {Entry | null} entry - The entry
 * @returns {{ path?: string, uid?: number }} Both
 */
const where = entry => ({ path: entry?.path, uid: entry?.uid });

describe('what is root’s alone', () => {
  const folder = 0o040_000;
  const link = 0o120_000;

  it('is what neither another owner, a group nor everybody can write', () => {
    /** @type {[number, number, number, boolean][]} */
    const cases = [
      [0, 0, folder | 0o755, true],
      [998, 998, folder | 0o700, false],
      [0, 998, folder | 0o2770, false],
      [0, 998, folder | 0o2750, true],
      [0, 0, folder | 0o775, true],
      [0, 0, folder | 0o777, false],
      [0, 998, link | 0o777, true],
      [998, 0, link | 0o777, false],
    ];

    for (const [owner, gid, mode, alone] of cases) {
      assert.equal(
        isRootsAlone({ uid: owner, gid, mode }),
        alone,
        `${owner}:${gid} ${mode.toString(8)}`
      );
    }
  });

  it('is what stands in a sticky folder, but not what is still to be made there', () => {
    const tmp = { uid: 0, gid: 0, mode: folder | 0o1777 };
    assert.equal(isRootsAlone(tmp, false), true);
    assert.equal(isRootsAlone(tmp, true), false);
  });
});

describe('who can change a path', { skip: uid === 0 }, () => {
  /** @type {string} */
  let dir;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'vsp-owners-'));
    await mkdir(join(dir, 'folder'));
    await symlink('/usr', join(dir, 'link'));
    await symlink('link', join(dir, 'folder', 'again'));
    await symlink('../link/bin', join(dir, 'folder', 'up'));
    await symlink('loop', join(dir, 'loop'));
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('is nobody but root where root owns every folder and link', async () => {
    const paths = [
      '/',
      '/usr/bin/env',
      '/usr/none/at/all',
      '/usr/../usr/./bin',
    ];

    for (const path of paths) {
      const theirs = await othersOnTheWay(path);
      assert.equal(theirs, null, path);
    }
  });

  it('is the owner of a link on the way, wherever it leads', async () => {
    const link = { path: join(dir, 'link'), uid };

    for (const path of ['link', 'link/bin/env', 'folder/up/env']) {
      const theirs = await othersOnTheWay(join(dir, path));
      assert.deepEqual(where(theirs), link, path);
    }

    const target = await ownerOf(join(dir, 'link', 'bin'));
    assert.equal(target, 0, 'what it leads to is root’s all the same');
  });

  it('is the owner of the last folder of a path that does not exist', async () => {
    const missing = join(dir, 'folder', 'none', 'at', 'all');
    const theirs = await othersOnTheWay(missing);
    assert.deepEqual(where(theirs), { path: join(dir, 'folder'), uid });
    const owner = await ownerOf(missing);
    assert.equal(owner, uid);
    const dangling = await othersOnTheWay(join(dir, 'folder', 'again', 'x'));
    assert.deepEqual(where(dangling), {
      path: join(dir, 'folder', 'again'),
      uid,
    });
  });

  it('is an error, not root, where nobody may look', async () => {
    const closed = join(dir, 'closed');
    await mkdir(closed, { mode: 0o000 });

    for (const ask of [othersOnTheWay, ownerOf]) {
      await assert.rejects(ask(join(closed, 'home')), {
        code: 'E_FORBIDDEN',
        message: `cannot see who owns ${join(closed, 'home')} (EACCES)`,
      });
    }

    await chmod(closed, 0o700);
  });

  it('ends on links that lead in a circle', async () => {
    const theirs = await othersOnTheWay(join(dir, 'loop', 'x'));
    assert.deepEqual(where(theirs), { path: join(dir, 'loop'), uid });
  });
});
