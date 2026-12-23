import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { refusedSignIn } from '../sign-in-refusal.mjs';

const CODEX_401 =
  'unexpected status 401 Unauthorized: Incorrect API key provided: sk-1. You can find your API key at https://platform.openai.com/account/api-keys., url: https://api.openai.com/v1/responses';

/** What each CLI prints when its login is refused. */
const REFUSALS = [
  ['claude', 'Not logged in · Please run /login'],
  ['claude', 'Invalid API key · Please run /login'],
  ['claude', 'Invalid API key · Fix external API key'],
  ['claude', 'Login expired · Please run /login'],
  ['claude', 'Session expired. Please run /login to sign in again.'],
  ['claude', 'OAuth token revoked · Please run /login'],
  ['claude', 'OAuth token has expired · Please run /login'],
  ['claude', 'Failed to authenticate: your claude.ai login expired.'],
  [
    'claude',
    'Please run /login · API Error: 401 {"type":"error","error":{"type":"authentication_error"}}',
  ],
  ['claude', 'Error: Not logged in · Please run /login'],
  ['codex', `ERROR: ${CODEX_401}`],
  [
    'codex',
    `2026-12-23T08:01:12.403117Z ERROR codex_core::client: ${CODEX_401}`,
  ],
  [
    'codex',
    '2026-12-23T08:01:12.120403Z ERROR codex_login::auth: Failed to refresh token: Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.',
  ],
  ['codex', `stream error: ${CODEX_401}; retrying 1/5 in 200ms`],
  ['copilot', 'Error: Not logged in to GitHub Copilot'],
  ['copilot', 'GitHub Copilot authentication failed'],
];

/** What does not say that the login itself is refused. */
const OTHERS = [
  ['claude', 'Invalid API key · Fix external API key (HTTP 403 Forbidden)'],
  ['claude', 'Failed to authenticate. API Error: 403 Request not allowed'],
  ['claude', 'The registry said: Not logged in · Please run /login'],
  ['claude', 'npm error Invalid API key · Fix external API key'],
  ['claude', 'registry HTTP 401 Unauthorized: missing OAuth token'],
  [
    'codex',
    'unexpected status 403 Forbidden: Incorrect API key provided. See https://platform.openai.com/account/api-keys',
  ],
  [
    'codex',
    `2026-12-23T08:01:12.120403Z ERROR codex_core::tools::router: error=npm test printed ${CODEX_401}`,
  ],
  ['codex', 'Not logged in · Please run /login'],
  ['copilot', 'The hook says: not logged in to GitHub Copilot'],
  ['grok', 'Not logged in · Please run /login'],
];

describe('refusedSignIn', () => {
  for (const [provider, line] of REFUSALS) {
    it(`takes ${provider}'s own “${line.slice(0, 70)}” for a refusal`, () => {
      const stderr = `git fetch origin: HTTP 403 access denied\n${line}\nbye`;
      assert.equal(refusedSignIn(provider, { stderr }), true);
    });
  }

  for (const [provider, line] of OTHERS) {
    it(`does not take “${line.slice(0, 90)}” for a refusal by ${provider}`, () => {
      const stderr = `starting\n${line}`;
      assert.equal(refusedSignIn(provider, { stderr }), false);
    });
  }

  it('reads an error event more freely than a result', () => {
    const quote = 'The registry answered HTTP 401 Unauthorized';
    const result = { isError: true, resultText: quote };
    assert.equal(refusedSignIn('claude', { error: quote }), true);
    assert.equal(refusedSignIn('claude', result), false);
    const error = 'Login expired · Please run /login';
    assert.equal(refusedSignIn('claude', { error }), true);
    const forbidden = 'HTTP 403 Forbidden: authentication required';
    assert.equal(refusedSignIn('claude', { error: forbidden }), false);
    // An agent can write these words in a report that did not fail.
    assert.equal(refusedSignIn('claude', { resultText: error }), false);
  });
});
