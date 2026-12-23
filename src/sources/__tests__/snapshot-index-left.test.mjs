import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, mock } from 'node:test';

import {
  createFakeRemote,
  FAKE_PRIVATE_KEY,
  fakeRemote,
} from '#test/remote.mjs';

import { SNAPSHOT_INDEX_PREFIX } from '../constants.mjs';
import { createSourceGit } from '../git.mjs';

mock.module('#executor/remove-tree.mjs', {
  namedExports: {
    removeTree: async () => {
      throw new Error('not allowed');
    },
  },
});

const { pullSnapshot } = await import('../snapshot.mjs');

describe('a folder of an earlier pull that cannot be removed', () => {
  it('is reported, and the pull goes on', async () => {
    await using server = await createFakeRemote();
    await using base = await mkdtempDisposable(join(tmpdir(), 'snap-'));
    await mkdir(join(server.dir, 'site'));
    await writeFile(join(server.dir, 'site', 'a.txt'), 'a\n');
    const repoDir = join(base.path, 'repos', 'site');
    const warn = mock.fn();
    const input = {
      home: base.path,
      project: 'site',
      repoDir,
      remote: fakeRemote({ kind: 'sftp', root: 'site' }),
      credentials: { privateKey: FAKE_PRIVATE_KEY },
      tools: server.tools,
      git: createSourceGit(),
      force: true,
      clock: { now: () => Date.now() },
      log: /** @type {any} */ ({ warn }),
    };
    await pullSnapshot(input);
    assert.equal(warn.mock.callCount(), 0);

    const opened = join(repoDir, '.git', `${SNAPSHOT_INDEX_PREFIX}-opened`);
    await mkdir(opened);
    await chmod(opened, 0o770);
    await writeFile(join(server.dir, 'site', 'b.txt'), 'b\n');
    const state = await pullSnapshot(input);
    assert.equal(state.changed, true);
    assert.equal(warn.mock.callCount(), 1);
    assert.deepEqual(warn.mock.calls[0].arguments[0], { left: [opened] });
  });
});
