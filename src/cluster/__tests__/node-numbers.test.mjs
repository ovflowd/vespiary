import assert from 'node:assert/strict';
import { it } from 'node:test';

import { completeBody, failBody, runningBody } from '../schemas.mjs';

const lease = { jobId: 'j', leaseToken: 't' };

it('an exit code that no column holds does not keep a job from ending', () => {
  for (const [sent, kept] of [
    [0, 0],
    [255, 255],
    [-1, -1],
    [null, null],
    [2 ** 31 - 1, 2 ** 31 - 1],
    // An access violation on Windows.
    [0xc0000005, null],
    [Number.MAX_SAFE_INTEGER, null],
  ]) {
    for (const [schema, body] of /** @type {const} */ ([
      [completeBody, lease],
      [failBody, { ...lease, error: 'red' }],
    ])) {
      const { exitCode } = schema.parse({ ...body, exitCode: sent });
      assert.equal(exitCode, kept);
    }
  }
  assert.equal(completeBody.parse(lease).exitCode, undefined);
  assert.ok(
    !failBody.safeParse({ ...lease, error: 'x', exitCode: 1.5 }).success
  );
  assert.equal(runningBody.parse({ ...lease, pid: 2 ** 40 }).pid, null);
  assert.equal(runningBody.parse({ ...lease, pid: 77 }).pid, 77);
});
