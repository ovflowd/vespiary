import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { canSignIn, loginEnded, loginStatus } from '../login.mjs';

describe('sign-in helpers', () => {
  it('tells which accounts can sign in from the dashboard', () => {
    assert.equal(canSignIn({ authKind: 'cli_login', provider: 'codex' }), true);
    assert.equal(
      canSignIn({ authKind: 'oauth_token', provider: 'claude' }),
      true
    );
    assert.equal(
      canSignIn({ authKind: 'oauth_token', provider: 'grok' }),
      false
    );
    assert.equal(canSignIn({ authKind: 'api_key', provider: 'claude' }), false);
  });

  it('knows the final states and how to word each state', () => {
    assert.equal(loginEnded(null), false);
    assert.equal(loginEnded({ state: 'waiting_for_code' }), false);
    assert.equal(loginEnded({ state: 'expired' }), true);
    assert.deepEqual(loginStatus({ state: 'done' }), {
      text: 'Signed in.',
      tone: 'ok',
    });
    assert.equal(loginStatus({ state: 'failed' }).tone, 'danger');
    assert.equal(loginStatus({ state: 'starting' }).tone, 'info');
  });
});
