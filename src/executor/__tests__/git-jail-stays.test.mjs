import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { assertStays } from '../git-jail-fixed.mjs';

it('names the highest of the open folders above a path', async t => {
  const root = await mkdtemp(join(tmpdir(), 'stays-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const upper = join(root, 'upper');
  const lower = join(upper, 'lower');
  await mkdir(lower, { recursive: true });
  await chmod(upper, 0o770);
  await chmod(lower, 0o770);

  await assert.rejects(assertStays(join(lower, 'repository')), error => {
    const { message } = /** @type {Error} */ (error);
    assert.match(message, /upper'? can be changed/);
    assert.doesNotMatch(message, /lower/);
    return true;
  });
});
