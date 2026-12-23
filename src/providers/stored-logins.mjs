import { hash } from 'node:crypto';

import { z } from 'zod';

import { DAY_MS, MINUTE_MS } from '#core/constants.mjs';

/**
 * The logins the CLIs renew, as their login files hold them. A job's agent can
 * write its copy, so only the fields named here are read from one and put into
 * the account's own file. Codex also keeps there the address its refresh token
 * is sent to, which must stay the account's.
 *
 * The shapes come from Claude Code 2.1.112's script, codex-rs/login 0.179.0 and
 * the field names in the Grok Build 1.0.116 binary, whose docs don't show it.
 */

/** @import { StoredLogin, StoredLoginShape } from './types.d.ts' */

/**
 * How far ahead an expiry may be: a later one would keep a planted login the
 * newest for good. Grok gives a login without an expiry 30 days.
 */
const EXPIRY_AHEAD_MS = 40 * DAY_MS;

const CODEX_CLAIMS = 'https://api.openai.com/auth';

const token = z.string().regex(/^[\x21-\x7E]+$/);
const optionalText = z.string().nullish();
const timestamp = z.iso.datetime({ offset: true });

/**
 * One text for the ids a login file gives its owner.
 *
 * @param {(string | null | undefined)[]} ids - Person and organisation
 * @returns {string | null} Null when the file names nobody
 */
const ownerOf = ids => ids.filter(Boolean).join('/') || null;

/**
 * @param {string[]} tokens - A login's access and refresh tokens
 * @returns {string} Their hash, so no token ends up in a job's state
 */
const keyOf = tokens => hash('sha256', JSON.stringify(tokens));

const claudeFile = z.object({
  claudeAiOauth: z.object({
    accessToken: token,
    refreshToken: token,
    expiresAt: z.number().positive(),
    refreshTokenExpiresAt: z.number().positive().nullish(),
    scopes: z.array(z.string()).nullish(),
    subscriptionType: optionalText,
    rateLimitTier: optionalText,
  }),
  organizationUuid: optionalText,
});

/** @type {StoredLoginShape} */
export const CLAUDE_STORED_LOGIN = {
  aheadMs: EXPIRY_AHEAD_MS,
  /**
   * @param {Record<string, unknown>} file - `.credentials.json`
   * @returns {StoredLogin | null} Its login, unless it is incomplete
   */
  read(file) {
    const { data } = claudeFile.safeParse(file);
    if (!data) {
      return null;
    }
    const fields = data.claudeAiOauth;

    return {
      key: keyOf([fields.accessToken, fields.refreshToken]),
      time: fields.expiresAt,
      owner: ownerOf([data.organizationUuid]),
      fields,
    };
  },
  /**
   * A refused Claude Code clears its login and leaves the rest of the file, so
   * this also fills a file without one.
   *
   * @param {Record<string, any>} file - The account's own file
   * @param {StoredLogin} login - The login to put there
   * @returns {Record<string, unknown>} The file with it
   */
  merge: (file, { fields }) => ({
    ...file,
    claudeAiOauth: { ...file.claudeAiOauth, ...fields },
  }),
};

const codexFile = z.object({
  // An API key, or another way to sign in, is nothing a job renews.
  auth_mode: z.literal('chatgpt').nullish(),
  tokens: z.object({
    id_token: token,
    access_token: token,
    refresh_token: token,
    account_id: optionalText,
  }),
  last_refresh: timestamp.nullish(),
});

const codexClaims = z.object({
  [CODEX_CLAIMS]: z.object({
    chatgpt_user_id: optionalText,
    user_id: optionalText,
  }),
});

/**
 * The person a Codex token names. Its signature is not checked.
 *
 * @param {string} jwt - An id or access token
 * @returns {string | null} The ChatGPT user, or null when it does not say
 */
const codexUser = jwt => {
  try {
    const payload = Buffer.from(jwt.split('.')[1] ?? '', 'base64url');
    const claims = codexClaims.parse(JSON.parse(payload.toString('utf8')));
    const user = claims[CODEX_CLAIMS];

    return user.chatgpt_user_id ?? user.user_id ?? null;
  } catch {
    return null;
  }
};

/** @type {StoredLoginShape} */
export const CODEX_STORED_LOGIN = {
  aheadMs: MINUTE_MS,
  /**
   * @param {Record<string, unknown>} file - `auth.json`
   * @returns {StoredLogin | null} Its ChatGPT login, unless it is incomplete
   * or its tokens name two people
   */
  read(file) {
    const { data } = codexFile.safeParse(file);
    if (!data) {
      return null;
    }
    const { tokens, last_refresh } = data;
    const users = [tokens.id_token, tokens.access_token]
      .map(codexUser)
      .filter(user => user !== null);
    if (new Set(users).size > 1) {
      return null;
    }

    return {
      key: keyOf([tokens.access_token, tokens.refresh_token]),
      time: last_refresh ? Date.parse(last_refresh) : null,
      owner: ownerOf([users[0], tokens.account_id]),
      fields: { tokens, ...(last_refresh && { last_refresh }) },
    };
  },
  /**
   * @param {Record<string, any>} file - The account's own file
   * @param {StoredLogin} login - The login to put there
   * @returns {Record<string, unknown> | null} The file with it, or null when
   * the account does not use a ChatGPT login any more
   */
  merge(file, { fields }) {
    if (!codexFile.safeParse(file).success) {
      return null;
    }

    return { ...file, ...fields, tokens: { ...file.tokens, ...fields.tokens } };
  },
};

const grokRecord = z.object({
  key: token,
  refresh_token: token,
  expires_at: optionalText,
  user_id: optionalText,
  principal_id: optionalText,
  team_id: optionalText,
  organization_id: optionalText,
});

/**
 * The records of a Grok file that hold a login it can renew. An API key is
 * kept in a record of its own.
 *
 * @param {Record<string, unknown>} file - `auth.json`, by scope
 * @returns {[string, unknown][]} The scopes and their records
 */
const grokRecords = file =>
  Object.entries(file).filter(
    ([, record]) =>
      typeof record === 'object' && record !== null && 'refresh_token' in record
  );

/** @type {StoredLoginShape} */
export const GROK_STORED_LOGIN = {
  aheadMs: EXPIRY_AHEAD_MS,
  /**
   * @param {Record<string, unknown>} file - `auth.json`, by scope
   * @returns {StoredLogin | null} Its login, unless one of them is incomplete
   */
  read(file) {
    const { data } = z
      .record(z.string(), grokRecord)
      .safeParse(Object.fromEntries(grokRecords(file)));
    const records = Object.entries(data ?? {});
    if (records.length === 0) {
      return null;
    }
    const times = records.map(([, { expires_at }]) =>
      Date.parse(expires_at ?? '')
    );
    const newest = Math.max(...times);

    return {
      key: keyOf(records.flatMap(([, r]) => [r.key, r.refresh_token])),
      time: Number.isNaN(newest) ? null : newest,
      owner: ownerOf(
        records.flatMap(([scope, r]) => [
          scope,
          r.user_id,
          r.principal_id,
          r.team_id,
          r.organization_id,
        ])
      ),
      fields: Object.fromEntries(
        records.map(([scope, { key, refresh_token, expires_at }]) => [
          scope,
          { key, refresh_token, ...(expires_at && { expires_at }) },
        ])
      ),
    };
  },
  /**
   * @param {Record<string, any>} file - The account's own file
   * @param {StoredLogin} login - The login to put there
   * @returns {Record<string, unknown> | null} The file with it, or null when
   * the account has no such login any more
   */
  merge(file, { fields }) {
    const scopes = Object.keys(fields);
    if (!scopes.every(scope => Object.hasOwn(file, scope))) {
      return null;
    }

    return {
      ...file,
      ...Object.fromEntries(
        scopes.map(scope => [scope, { ...file[scope], ...fields[scope] }])
      ),
    };
  },
};
