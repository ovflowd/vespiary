import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtempDisposable,
  readFile,
  rename,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { it } from 'node:test';

import { createPaths } from '#core/paths.mjs';
import { getProvider } from '#providers/registry.mjs';

import { ACCOUNT_DIR } from '../constants.mjs';
import { stageReviewAccount } from '../review-account.mjs';
import { claudeLogin, holds } from './fixtures/logins.mjs';

/** @import { WrapperRun } from '../types.d.ts' */

const FILE = '.credentials.json';

/**
 * Stages a review's login.
 *
 * @param {string} home - Vespiary's home
 * @returns {Promise<{ lent: string; level: (ended: boolean) => Promise<void>; staged: string; }>}
 */
const stage = async home => {
  const files = createPaths(home).job('j_review');
  const lent = join(files.dir, ACCOUNT_DIR, FILE);
  await mkdir(dirname(lent), { recursive: true });
  await mkdir(files.scratch, { recursive: true });
  await writeFile(lent, claudeLogin('first'));
  const env = { CLAUDE_CONFIG_DIR: dirname(lent) };
  const level = await stageReviewAccount(
    /** @type {WrapperRun} */ (
      /** @type {unknown} */ ({
        files,
        env,
        adapter: getProvider('claude'),
        spec: { provider: 'claude' },
        mode: 0o660,
      })
    )
  );

  return { lent, level, staged: join(env.CLAUDE_CONFIG_DIR, FILE) };
};

it('keeps the staged login of a review and its lent copy level while it runs', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-review-'));
  const { lent, level, staged } = await stage(dir.path);
  const second = claudeLogin('second', { at: 5 });
  await writeFile(lent, second);
  await level(false);
  await holds(staged, second);
  const { mode } = await stat(staged);
  assert.equal(mode & 0o777, 0o600);

  const third = claudeLogin('third', { at: 10 });
  await writeFile(staged, third);
  await level(false);
  await holds(lent, third);

  // Refused: the cleared login stays where it is.
  await writeFile(staged, '{"claudeAiOauth":{}}');
  await level(true);
  await holds(lent, third);
});

it('never follows a link a review put in place of its login directory', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-review-'));
  const { lent, level, staged } = await stage(dir.path);
  const first = await readFile(lent, 'utf8');
  const elsewhere = join(dir.path, 'elsewhere');
  const theirs = claudeLogin('elsewhere', { at: 5 });
  await mkdir(elsewhere);
  await writeFile(join(elsewhere, FILE), theirs);
  await rename(dirname(staged), join(dir.path, 'moved'));
  await symlink(elsewhere, dirname(staged));
  await level(false);
  await holds(lent, first);
  await writeFile(lent, claudeLogin('second', { at: 10 }));
  await level(true);
  await holds(join(elsewhere, FILE), theirs);
});
