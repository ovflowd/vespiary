import assert from 'node:assert/strict';
import { it } from 'node:test';

import { WebAuthnError } from '@simplewebauthn/browser';

import { describePasskeyError } from '../session.mjs';

it('says in plain words that the passkey window was cancelled', () => {
  const cause = new Error('The operation either timed out or was not allowed.');
  cause.name = 'NotAllowedError';
  const plain = 'The passkey prompt was cancelled or timed out.';
  assert.equal(describePasskeyError(cause), plain);
  assert.equal(
    describePasskeyError(
      new WebAuthnError({
        message: `${cause.message} See: https://www.w3.org/TR/webauthn-2/`,
        code: 'ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY',
        cause,
      })
    ),
    plain
  );
});
