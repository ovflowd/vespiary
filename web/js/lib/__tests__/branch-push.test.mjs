import assert from 'node:assert/strict';
import { it } from 'node:test';

import { clusterPush } from '../branch-push.mjs';

it('only clustered Git projects override disabled pushing', () => {
  for (const mode of ['member', 'satellite', 'standalone']) {
    assert.equal(clusterPush('git', mode), mode !== 'standalone');
    assert.equal(clusterPush('path', mode), false);
    assert.equal(clusterPush('sftp', mode), false);
  }
});
