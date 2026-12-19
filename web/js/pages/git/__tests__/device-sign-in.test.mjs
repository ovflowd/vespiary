import assert from 'node:assert/strict';
import { it } from 'node:test';

import { signInMethods } from '../device-sign-in.mjs';

it('keeps the same flows when adding an account and signing in again', () => {
  const oauth = {
    value: 'oauth',
    label: 'Device code with your own app (client ID)',
  };
  assert.deepEqual(signInMethods(), [
    { value: 'cli', label: 'Device code' },
    oauth,
  ]);
  assert.deepEqual(signInMethods('Sign in with device code'), [
    { value: 'cli', label: 'Sign in with device code' },
    oauth,
  ]);
});
