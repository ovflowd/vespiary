/**
 * The login files in an account's home and in the copies of them that jobs get:
 * what they hold, and whether a refusal is about the account's current login.
 */
import { hash } from 'node:crypto';
import { join } from 'node:path';

import { openNoFollow } from '#core/file-entry.mjs';
import { createKeyedLocks } from '#core/schedule.mjs';

import { LOGIN_FILE_MAX_BYTES } from './constants.mjs';

/** @import { LoginFile, ProviderAdapter, StoredLoginShape } from './types.d.ts' */

/** @typedef {Pick<ProviderAdapter, 'loginFiles' | 'storedLogin'>} LoginFiles */

/** A login file that is missing or unsafe to read. */
const NO_LOGIN = Object.freeze({ text: '', data: null, login: null });

/** One change of an account's login, or judgement of it, at a time: by home. */
export const loginLocks = createKeyedLocks();

/**
 * A JSON object's value, or null for any other text.
 *
 * @param {string} text - The text
 * @returns {Record<string, unknown> | null} The object
 */
const parseObject = text => {
  try {
    const value = JSON.parse(text);

    return typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
};

/**
 * What a login file's text holds.
 *
 * @param {string} text - The text
 * @param {StoredLoginShape} [shape] - What its CLI keeps there, if it renews it
 * @returns {LoginFile} The text, its contents and complete login, if any
 */
export const parseLogin = (text, shape) => {
  const data = parseObject(text);

  return { text, data, login: (data && shape?.read(data)) ?? null };
};

/**
 * Reads a login file: only a regular file of a sane size.
 *
 * @param {string} path - The file
 * @param {StoredLoginShape} shape - What its CLI keeps there
 * @param {{ planted?: boolean }} [options] - Whether an agent may have written
 * it: then a file with a second name is not read either
 * @returns {Promise<LoginFile>} Its text, contents and complete login, if any
 */
export const readLogin = async (path, shape, { planted = false } = {}) => {
  const opened = await openNoFollow(path, 'file');
  if (!opened) {
    return NO_LOGIN;
  }

  await using handle = opened.handle;
  const { nlink, size } = await handle.stat();
  if ((planted && nlink !== 1) || size > LOGIN_FILE_MAX_BYTES) {
    return NO_LOGIN;
  }

  const buffer = Buffer.alloc(size);
  const { bytesRead } = await handle.read(buffer, 0, size, 0);

  return parseLogin(buffer.toString('utf8', 0, bytesRead), shape);
};

/**
 * What identifies a file's login: its key, else the whole text.
 *
 * @param {LoginFile} file - The file
 * @returns {string} A hash
 */
export const loginKey = ({ text, login }) => login?.key ?? hash('sha256', text);

/**
 * The logins an account's home holds, to tell later whether they were renewed.
 *
 * @param {string} home - The account's home
 * @param {LoginFiles} adapter - Its provider
 * @returns {Promise<Record<string, string>>} The key of each login, by file
 */
export const homeLogins = async (home, { loginFiles, storedLogin: shape }) => {
  /** @type {Record<string, string>} */
  const keys = {};
  if (shape) {
    for (const name of loginFiles) {
      const file = await readLogin(join(home, name), shape);
      keys[name] = loginKey(file);
    }
  }

  return keys;
};

/**
 * Whether an account holds a complete login other than those a run tried.
 *
 * @param {string} home - The account's home
 * @param {LoginFiles} adapter - Its provider
 * @param {Record<string, string> | null} tried - The key of each login the run
 * tried, by file; null when that tells nothing
 * @returns {Promise<boolean>} True when the account has a login to try
 */
export const isRenewed = async (
  home,
  { loginFiles, storedLogin: shape },
  tried
) => {
  if (!shape || !tried) {
    return false;
  }
  for (const name of loginFiles) {
    const { login } = await readLogin(join(home, name), shape);
    if (login && login.key !== tried[name]) {
      return true;
    }
  }

  return false;
};

/**
 * Blames an account for a refused login, unless it holds another one by now.
 * An account counts as signed out until its login file changes again, so a
 * login that arrives must be seen here or be written after the blame.
 *
 * @param {string} home - The account's home
 * @param {{ adapter: LoginFiles, tried: Record<string, string> | null }} refused
 * - The account's provider, and the logins the refused run tried
 * @param {() => Promise<unknown>} blame - Marks the account
 * @returns {Promise<boolean>} Whether it holds another login and was spared
 */
export const blameLogin = (home, { adapter, tried }, blame) =>
  loginLocks.run(home, async () => {
    const renewed = await isRenewed(home, adapter, tried);
    if (!renewed) {
      await blame();
    }

    return renewed;
  });
