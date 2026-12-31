import assert from 'node:assert/strict';
import { mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { tempDirectory } from '#test/temp.mjs';

import { assertNoLink } from '../job-sandbox.mjs';

describe('a confined job', () => {
  it('refuses a project folder that is a committed link', async () => {
    await using temp = await tempDirectory('job-sandbox-');
    const dir = temp.path;
    const root = join(dir, 'worktree');
    await mkdir(join(root, 'app'), { recursive: true });
    await mkdir(join(dir, 'other'));
    await symlink(join(dir, 'other'), join(root, 'linked'));
    await assertNoLink(root, root);
    await assertNoLink(root, join(root, 'app'));
    await assert.rejects(assertNoLink(root, join(root, 'linked')), /is a link/);
  });
});
