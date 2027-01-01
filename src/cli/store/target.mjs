import { join, resolve } from 'node:path';

import { SQLITE_FILE_NAME } from '#config/constants.mjs';
import { resolveValueRef } from '#config/value-ref.mjs';
import { invalid } from '#core/errors.mjs';
import { redactUserinfo } from '#core/url.mjs';

/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { StoreSpec } from './types.d.ts' */

const REF = /^(?:env|file):/;
const POSTGRES = /^postgres(?:ql)?:\/\//;

const QUERY_PASSWORD = /([?&](?:password|sslpassword)=)[^&#\s]*/g;

/** A password in a URL, also in one that the URL parser refuses. */
const PASSWORD = /\/\/[^/?#]*:[^/?#]*@|[?&]password=/;

/**
 * The store that `vespiary store move` names, and what config.yaml is to hold
 * for it. A password comes from a file or a variable only, so it is in no
 * command line and not in config.yaml.
 *
 * @param {string} to - `sqlite`, a path, a postgres URL, or `env:` or `file:`
 * @param {{ home: string, cwd: string, env: NodeJS.ProcessEnv }} at - Where
 * @returns {Promise<StoreSpec>} The store
 */
export const parseStore = async (to, { home, cwd, env }) => {
  if (to === 'sqlite') {
    return {
      driver: 'sqlite',
      url: join(home, SQLITE_FILE_NAME),
      written: null,
    };
  }

  const ref = REF.test(to);
  let value = to;
  if (ref) {
    value = await resolveValueRef(to, env);
  }

  if (POSTGRES.test(value)) {
    if (!ref && PASSWORD.test(value)) {
      throw invalid(
        'put a URL with a password into a file that only this user can read, and name it as file:/path'
      );
    }

    return { driver: 'postgres', url: value, written: to };
  }

  if (value.includes('://')) {
    throw invalid('give sqlite, a path, or a postgres:// URL');
  }

  const path = resolve(ref ? home : cwd, value);

  return { driver: 'sqlite', url: path, written: ref ? to : path };
};

/**
 * Whether two names are the same database. Two spellings of one PostgreSQL
 * database are not found here: its data then makes it refuse as a target.
 *
 * @param {BootstrapConfig['store']} one - A store
 * @param {BootstrapConfig['store']} other - Another
 * @returns {boolean} True when they are named alike
 */
export const sameStore = (one, other) =>
  one.driver === other.driver && one.url === other.url;

/**
 * How a message names a store, without a password.
 *
 * @param {BootstrapConfig['store']} store - The store
 * @returns {string} Its path or URL
 */
export const storeName = ({ driver, url }) =>
  driver === 'sqlite'
    ? String(url)
    : redactUserinfo(String(url)).replaceAll(QUERY_PASSWORD, '$1***');
