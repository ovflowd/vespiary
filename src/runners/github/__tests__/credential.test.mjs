import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { accountCredential, checkRunnerAccount } from '../credential.mjs';

/**
 * A git account record for tests.
 *
 * @param {Record<string, unknown>} [given] - Fields to change
 * @returns {any} The account
 */
const accountOf = (given = {}) => ({
  id: 'ga_1',
  label: 'acme',
  host: 'github.com',
  hostType: 'github',
  method: 'token',
  appId: null,
  hasSecret: true,
  ...given,
});

describe('GitHub runner credentials from git accounts', () => {
  it('maps a GitHub App or a token account', () => {
    const key = `-----BEGIN PRIVATE KEY-----\n${'A'.repeat(64)}\n-----END PRIVATE KEY-----\n`;

    assert.deepEqual(
      accountCredential(
        accountOf({ method: 'github-app', appId: 'Iv23abc' }),
        key
      ),
      { type: 'app', appId: 'Iv23abc', privateKey: key }
    );
    assert.deepEqual(
      accountCredential(
        accountOf(),
        'github_pat_11TOKENTOKENTOKEN000000000000000\n'
      ),
      { type: 'token', token: 'github_pat_11TOKENTOKENTOKEN000000000000000' }
    );
  });

  it('refuses accounts that cannot register runners, never quoting the secret', () => {
    assert.throws(
      () =>
        checkRunnerAccount(
          accountOf({ hostType: 'gitlab', host: 'gitlab.com' })
        ),
      /runners need a github\.com account/
    );
    assert.throws(
      () => checkRunnerAccount(accountOf({ method: 'ssh' })),
      /uses ssh: runners need a GitHub App or a token account/
    );
    assert.throws(
      () => checkRunnerAccount(accountOf({ method: 'oauth' })),
      /uses oauth/
    );
    assert.throws(
      () => checkRunnerAccount(accountOf({ hasSecret: false })),
      /has no secret/
    );
    assert.throws(
      () => accountCredential(accountOf(), 'not a token!'),
      error => !String(error).includes('not a token!')
    );
  });
});
