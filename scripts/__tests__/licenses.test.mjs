import assert from 'node:assert/strict';
import { it } from 'node:test';

import { checkFiles, checkLicense } from '../licenses.mjs';

it('rejects unknown and incompatible licenses and unlisted assets or vendor files', () => {
  for (const license of ['NOASSERTION', 'AGPL-3.0-only', 'MIT OR Unknown']) {
    assert.throws(() => checkLicense('fixture', license), /review license/);
  }
  for (const file of [
    'web/custom.woff2',
    'logo.PNG',
    'vendor/unknown.js',
    'web/vendor/redoc/extra.js',
  ]) {
    assert.throws(() => checkFiles([file]), /asset source|vendor file/);
  }
});
