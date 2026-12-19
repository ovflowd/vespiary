import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { accountState } from '../../account-status.mjs';
import { freeLabel } from '../account-form.mjs';

describe('account form', () => {
  it('suggests a label no account has yet', () => {
    assert.equal(freeLabel('Claude Code API key', []), 'Claude Code API key');
    assert.equal(
      freeLabel('Claude Code API key', [
        'claude code api key',
        'Claude Code API key 2',
      ]),
      'Claude Code API key 3'
    );
  });

  it('tells a signed-in account from one that needs a sign-in', () => {
    const cli = {
      provider: 'codex',
      authKind: 'cli_login',
      enabled: true,
      secret: { set: false },
      lastUsedAt: null,
      lastErrorClass: null,
      lastError: null,
    };
    assert.equal(accountState(cli).text, 'needs sign-in');
    assert.equal(accountState({ ...cli, lastUsedAt: 1 }).text, 'needs sign-in');
    assert.equal(accountState({ ...cli, lastVerifiedAt: 1 }).text, 'ok');
    assert.equal(
      accountState({
        ...cli,
        lastUsedAt: 1,
        lastErrorClass: 'auth',
        lastError: 'not logged in: CODEX_HOME=/accounts/acc_429abc',
      }).action,
      'login'
    );
    assert.equal(
      accountState({
        ...cli,
        authKind: 'api_key',
        lastErrorClass: 'auth',
        lastError: 'bad key',
      }).text,
      'failing'
    );
    assert.equal(accountState({ ...cli, enabled: false }).text, 'disabled');
  });
});
