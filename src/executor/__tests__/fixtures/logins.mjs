import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

/** Made-up logins in the shape each CLI keeps, for tests about their copies. */

/**
 * @typedef {object} FakeLogin
 * @property {number} [at] - Its renewal, in minutes from `now`
 * @property {number} [now] - The time, for a daemon with a clock of its own
 * @property {string} [org] - Its organisation
 * @property {string} [user] - Its person
 */

const MINUTE = 60_000;

/**
 * @param {Record<string, unknown>} claims - What the token says
 * @returns {string}
 */
const jwt = claims =>
  [
    'e30',
    Buffer.from(JSON.stringify(claims)).toString('base64url'),
    'sig',
  ].join('.');

/**
 * A `.credentials.json`.
 *
 * @param {string} name - Tells its tokens apart
 * @param {FakeLogin} [login] - When it was renewed, and whose it is
 * @returns {string}
 */
export const claudeLogin = (name, { at = 0, now = Date.now(), org } = {}) =>
  JSON.stringify({
    claudeAiOauth: {
      accessToken: `made-up-access-${name}`,
      refreshToken: `made-up-refresh-${name}`,
      expiresAt: now + (480 + at) * MINUTE,
      scopes: ['user:inference'],
      subscriptionType: 'max',
      rateLimitTier: null,
    },
    ...(org && { organizationUuid: org }),
  });

/**
 * An `auth.json` of a ChatGPT login.
 *
 * @param {string} name - Tells its tokens apart
 * @param {FakeLogin} [login] - When it was renewed, and whose it is
 * @returns {string}
 */
export const codexLogin = (
  name,
  { at = 0, now = Date.now(), org = 'made-up-org', user = 'made-up-user' } = {}
) => {
  const claims = { 'https://api.openai.com/auth': { chatgpt_user_id: user } };

  return JSON.stringify({
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: jwt(claims),
      access_token: jwt({ ...claims, jti: name }),
      refresh_token: `made-up-refresh-${name}`,
      account_id: org,
    },
    last_refresh: new Date(now + (at - 60) * MINUTE)
      .toISOString()
      .replace('Z', '123456Z'),
  });
};

/**
 * An `auth.json` of Grok Build, by scope.
 *
 * @param {string} name - Tells its tokens apart
 * @param {FakeLogin} [login] - When it was renewed, and whose it is
 * @returns {string}
 */
export const grokLogin = (
  name,
  { at = 0, now = Date.now(), org, user = 'made-up-user' } = {}
) =>
  JSON.stringify({
    'https://auth.example::made-up-client': {
      key: `made-up-access-${name}`,
      refresh_token: `made-up-refresh-${name}`,
      expires_at: new Date(now + (360 + at) * MINUTE).toISOString(),
      user_id: user,
      team_id: org ?? null,
    },
  });

/** Each provider's login file, a login in it, and what a refusal leaves. */
export const LOGINS = {
  claude: {
    file: '.credentials.json',
    login: claudeLogin,
    /** @param {any} data - The file */
    clear: data => {
      data.claudeAiOauth.accessToken = '';
      data.claudeAiOauth.refreshToken = '';
      data.claudeAiOauth.expiresAt = 0;
    },
  },
  codex: {
    file: 'auth.json',
    login: codexLogin,
    /** @param {any} data - The file */
    clear: data => {
      delete data.tokens;
    },
  },
  grok: {
    file: 'auth.json',
    login: grokLogin,
    /** @param {any} data - The file */
    clear: data => {
      for (const record of Object.values(data)) {
        record.refresh_token = '';
      }
    },
  },
};

/**
 * Asserts what a login file holds.
 *
 * @param {string} path - The file
 * @param {string} text - Its expected text
 * @param {string} [message] - What it means
 */
export const holds = async (path, text, message) => {
  const actual = await readFile(path, 'utf8');
  assert.equal(actual, text, message);
};
