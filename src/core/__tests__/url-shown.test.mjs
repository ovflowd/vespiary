import assert from 'node:assert/strict';
import { it } from 'node:test';

import { shownAddress } from '../url.mjs';

it('shows an address that clients read differently as it is stored', () => {
  for (const address of [
    'https://github.com\\@evil.invalid/x.git',
    'https://github.com /@evil.invalid/x.git',
  ]) {
    assert.equal(shownAddress(address), address);
  }

  assert.equal(
    shownAddress('https://github.com\n@evil.invalid/x.git'),
    'https://github.com\\x0a@evil.invalid/x.git'
  );
});
