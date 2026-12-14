import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import { describe, it } from 'node:test';

import { unitName, withUserRuntimeDir } from '../launcher.mjs';

describe('withUserRuntimeDir', () => {
  it("finds the user manager's runtime directory only when it is not set already", async () => {
    const set = { XDG_RUNTIME_DIR: '/somewhere' };
    const kept = await withUserRuntimeDir(set);
    assert.equal(kept, set);
    const filled = await withUserRuntimeDir({ PATH: '/bin' });
    const dir = `/run/user/${process.getuid?.()}`;
    const info = await stat(dir).catch(() => null);
    assert.deepEqual(
      filled,
      info?.isDirectory()
        ? { PATH: '/bin', XDG_RUNTIME_DIR: dir }
        : { PATH: '/bin' }
    );
  });
});

describe('unitName', () => {
  it("names a job's transient unit after the job", () => {
    assert.equal(unitName('job-1'), 'vespiary-job-job-1');
  });
});
