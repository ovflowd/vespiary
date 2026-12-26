import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmod,
  mkdir,
  readdir,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { pathExists } from '#core/file-entry.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { attemptScratch, clearReviews } from '../review-scratch.mjs';

/** Files of the user outside the scratch. */
const FILES = 40;

/** Puts links where folders are, as a process that setup left behind could. */
const SWAPPER = `const fs = require('node:fs');
const [scratch, outside] = process.argv.slice(1);
process.stdout.write('ready');
for (;;) {
  for (let i = 0; i < 20; i++) {
    const folder = scratch + '/export/d' + i;
    const moved = scratch + '/export/m' + i;
    try {
      fs.renameSync(folder, moved);
      fs.symlinkSync(outside, folder);
      fs.unlinkSync(folder);
      fs.renameSync(moved, folder);
    } catch {}
  }
}`;

it(
  'deletes nothing outside while a process swaps its folders for links',
  { skip: process.platform !== 'linux' },
  async () => {
    await using dir = await tempDirectory('vespiary-scratch-');
    const outside = join(dir.path, 'outside');
    await mkdir(outside);
    for (let i = 0; i < FILES; i++) {
      await writeFile(join(outside, `f${i}`), 'x');
    }
    await chmod(outside, 0o500);
    for (let round = 0; round < 20; round++) {
      const scratch = attemptScratch(join(dir.path, 'scratch'), `a${round}`);
      // Closed, as package managers leave some: they are opened to delete them.
      for (let i = 0; i < 20; i++) {
        const folder = join(scratch, 'export', `d${i}`);
        await mkdir(join(folder, 'e'), { recursive: true });
        await chmod(folder, 0o500);
      }
      const swapper = spawn(process.execPath, [
        '-e',
        SWAPPER,
        scratch,
        outside,
      ]);
      await once(swapper.stdout, 'data');
      // A folder that keeps filling up may stay for the next try.
      await clearReviews(dir.path, `a${round}`).catch(() => {});
      swapper.kill('SIGKILL');
      await once(swapper, 'exit');
      await clearReviews(dir.path, `a${round}`);
      const left = await pathExists(scratch);
      assert.equal(left, false);
    }
    const files = await readdir(outside);
    const { mode } = await stat(outside);
    await chmod(outside, 0o700);
    assert.equal(files.length, FILES);
    assert.equal(mode & 0o777, 0o500);
  }
);

it('deletes a link in place of the scratch and nothing behind it', async () => {
  await using dir = await tempDirectory('vespiary-scratch-');
  const login = join(dir.path, 'other', 'account-x', 'auth.json');
  await mkdir(join(dir.path, 'other', 'account-x'), { recursive: true });
  await writeFile(login, '{}');
  const scratch = attemptScratch(join(dir.path, 'scratch'), 'a');
  await symlink(join(dir.path, 'other'), scratch);
  await clearReviews(dir.path);
  const link = await pathExists(scratch);
  assert.equal(link, false);
  const kept = await pathExists(login);
  assert.equal(kept, true);
});
