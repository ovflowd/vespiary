import assert from 'node:assert/strict';
import { it } from 'node:test';

import { compareVersions } from '../version-order.mjs';

it('ignores build metadata on releases and prereleases', () => {
  assert.equal(compareVersions('1.2.3+build.10', '1.2.3'), 0);
  assert.equal(compareVersions('v1.2.3-rc.2+build-xyz', '1.2.3-rc.2'), 0);
  assert.ok(compareVersions('1.2.3-rc.2+build', '1.2.3-rc.10') < 0);
});
