import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { leaseBody } from '../schemas.mjs';

describe('cluster schemas', () => {
  it('takes a per-provider limit of 0 from a node that cannot run it', () => {
    const body = leaseBody.parse({ providerLimits: { ollama: 1, mlx: 0 } });
    assert.deepEqual(body.providerLimits, { ollama: 1, mlx: 0 });
    assert.equal(
      leaseBody.safeParse({ providerLimits: { mlx: -1 } }).success,
      false
    );
  });
});
