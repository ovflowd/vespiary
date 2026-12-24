import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/jobs/j1' },
  addEventListener() {},
  history: { replaceState() {} },
});
const { status } = await import('../../../lib/status.mjs');
const { madeCommits, showsChanges } = await import('../changes.mjs');

const JOB = {
  id: 'j1',
  state: 'succeeded',
  createdBy: 'cli',
  leaseNode: 'n_here',
  metadata: {
    commits: 1,
    commit: 'a'.repeat(40),
    baseCommit: 'b'.repeat(40),
  },
};

afterEach(() => {
  status.value = null;
});

describe('which jobs show their changes', () => {
  it('takes the jobs whose changes the API returns', () => {
    assert.equal(madeCommits(JOB), true);

    for (const other of [
      { state: 'running' },
      { state: 'failed' },
      { createdBy: 'merge-queue' },
      { metadata: { commits: 0, commit: null } },
      { metadata: { ...JOB.metadata, commit: 12_345 } },
      { metadata: { ...JOB.metadata, commit: '../../../other/repository' } },
      { metadata: undefined },
    ]) {
      const job = { ...JOB, ...other };
      assert.equal(madeCommits(job), false, JSON.stringify(other));
      assert.equal(showsChanges(job), false, JSON.stringify(other));
    }
  });

  it('leaves out jobs another node ran', () => {
    status.value = /** @type {any} */ ({ node: { id: 'n_here' } });
    assert.equal(showsChanges(JOB), true);
    assert.equal(showsChanges({ ...JOB, leaseNode: 'n_other' }), false);
  });

  it('leaves out jobs of versions that recorded no base', () => {
    const { baseCommit, ...metadata } = JOB.metadata;
    assert.equal(showsChanges({ ...JOB, metadata }), false, baseCommit);
  });

  it('shows the tab while this node is not known yet', () => {
    assert.equal(showsChanges(JOB), true);
  });
});
