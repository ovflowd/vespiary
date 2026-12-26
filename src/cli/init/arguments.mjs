import { isAbsolute, resolve } from 'node:path';

import { InvalidArgumentError } from 'commander';

import { PLATFORMS, PROVIDER_IDS } from '#config/constants.mjs';
import { invalid } from '#core/errors.mjs';
import { pathExistsSync } from '#core/file-entry.mjs';
import { PERSON_ROLES } from '#services/constants.mjs';
import { PROJECT_NAME } from '#services/projects.mjs';

import { choice, list } from '../arguments.mjs';
import { ACCOUNT_KINDS, DEFAULT_LISTEN, MAX_PORT } from '../constants.mjs';

/** @import { Listen } from '../types.d.ts' */

const LISTEN = /^(?:(\[[^\]]+\]|[^:]+):)?(\d{1,5})$/;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const BARE_NAME = /^[\w.-]+$/;
const GIT_URL = /^(https?|ssh|git|file):\/\//;
const SCP_URL = /^[\w.-]+@[\w.-]+:[\w./~-]+$/;

/**
 * Parses `7700`, `0.0.0.0:7700` or `[::1]:7700` (a commander argParser).
 *
 * @param {string} value - The address
 * @returns {Listen} The host (loopback by default) and port
 */
export const parseListen = value => {
  const match = LISTEN.exec(value.trim());
  const port = Number(match?.[2]);

  if (!match || port > MAX_PORT) {
    throw new InvalidArgumentError('expected [host:]port, e.g. 127.0.0.1:7700');
  }

  const host = (match[1] ?? DEFAULT_LISTEN.host).replace(/^\[(.*)\]$/, '$1');

  return { host, port };
};

/**
 * Whether the `@` at `at` is part of the source rather than a branch
 * separator: URL user info (`https://u@host/`) or a bare name.
 *
 * @param {string} value - The whole `source@branch` text
 * @param {number} at - The position of the last `@`
 * @returns {boolean} True when the `@` belongs to the source
 */
const atBelongsToSource = (value, at) => {
  const scheme = URL_SCHEME.exec(value);

  if (scheme) {
    const authorityEnd = value.indexOf('/', scheme[0].length);

    return authorityEnd === -1 || at < authorityEnd;
  }

  return BARE_NAME.test(value.slice(0, at));
};

/**
 * Splits `source@branch`, leaving the `@` of scp-style (`git@host:repo`) and
 * URL user info (`https://u@host/`) alone.
 *
 * @param {string} value - The source, maybe with a branch
 * @returns {{ source: string, branch: string | null }} The source and branch
 */
export const splitBranch = value => {
  const at = value.lastIndexOf('@');
  const branch = value.slice(at + 1);
  const whole = { source: value, branch: null };

  if (at <= 0 || !branch || branch.includes(':')) {
    return whole;
  }

  return atBelongsToSource(value, at)
    ? whole
    : { source: value.slice(0, at), branch };
};

/**
 * Parses `name=<git-url|path>[@branch]` into a project seed entry. Relative
 * paths resolve against `cwd`.
 *
 * @param {string} value - The `--project` value
 * @param {string} cwd - The working directory
 * @returns {Record<string, unknown>} The project seed entry
 */
export const parseProjectArg = (value, cwd) => {
  const eq = value.indexOf('=');

  if (eq < 1) {
    throw invalid(
      `--project expects name=<git-url|path>[@branch], got ${JSON.stringify(value)}`
    );
  }

  const name = value.slice(0, eq);

  if (!PROJECT_NAME.test(name)) {
    throw invalid(
      `project name ${JSON.stringify(name)}: lower-case letters, digits, . - _`
    );
  }

  const { source, branch } = splitBranch(value.slice(eq + 1));
  const defaultBranch = branch ? { defaultBranch: branch } : {};

  // Resolved, it would be the current directory: what an unset variable leaves.
  if (!source) {
    throw invalid(`--project ${name}: the git URL or path is empty`);
  }

  if (GIT_URL.test(source) || SCP_URL.test(source)) {
    return { name, sourceKind: 'git', source, ...defaultBranch };
  }

  const path = isAbsolute(source) ? source : resolve(cwd, source);

  if (!pathExistsSync(path)) {
    throw invalid(`--project ${name}: ${path} does not exist`);
  }

  return { name, sourceKind: 'path', source: path, ...defaultBranch };
};

/**
 * Parses `Alice:owner,approver` into a person seed entry (the name may contain
 * spaces; roles follow the last colon). The roles are required like
 * `people add --role`: a bare name must not silently become an owner.
 *
 * @param {string} value - The `--person` value
 * @returns {{ name: string, roles: string[] }} The person seed entry
 */
export const parsePersonArg = value => {
  const colon = value.lastIndexOf(':');
  const name = (colon === -1 ? value : value.slice(0, colon)).trim();
  const roles = colon === -1 ? [] : list(value.slice(colon + 1), []);

  if (!name) {
    throw invalid('--person needs a name');
  }

  if (roles.length === 0) {
    throw invalid(
      `--person expects name:role[,role] (${PERSON_ROLES.join(', ')}); use --owner <name> for the owner`
    );
  }

  for (const role of roles) {
    choice(PERSON_ROLES, 'role')(role);
  }

  return { name, roles };
};

/**
 * Parses `claude=env:ANTHROPIC_API_KEY`, `claude:oauth=-`, `codex:login` or
 * `grok=@/run/keys/xai` into provider, credential kind and secret source.
 *
 * @param {string} value - The `--account` value
 * @returns
 * {{ provider: string, kind: 'api_key' | 'oauth_token' | 'cli_login', source: string | null }}
 * The account, with no source for a CLI login
 */
export const parseAccountArg = value => {
  const eq = value.indexOf('=');
  const head = eq === -1 ? value : value.slice(0, eq);
  const source = eq === -1 ? null : value.slice(eq + 1);
  const [provider = '', kindText = '', extra] = head.split(':');

  if (!(/** @type {readonly string[]} */ (PROVIDER_IDS).includes(provider))) {
    throw invalid(
      `--account: unknown provider ${JSON.stringify(provider)} (one of ${PROVIDER_IDS.join(', ')})`
    );
  }

  const named = ACCOUNT_KINDS[kindText];

  if (!named || extra !== undefined) {
    throw invalid(`--account ${head}: kind must be api-key, oauth or login`);
  }

  const kind = source === 'login' ? 'cli_login' : named;

  if (kind !== 'cli_login' && !source) {
    throw invalid(`--account ${head} needs =<env:VAR|file:path|@file|->`);
  }

  return { provider, kind, source: kind === 'cli_login' ? null : source };
};

/**
 * Parses repeated `--group [platform=]id` values into group ids per platform
 * (`*` for every platform).
 *
 * @param {string[]} values - The `--group` values
 * @returns {Record<string, string>} Platform → group id
 */
export const parseGroupArgs = values => {
  /** @type {Record<string, string>} */
  const groups = {};

  for (const value of values) {
    const eq = value.indexOf('=');
    const platform = eq === -1 ? '*' : value.slice(0, eq);
    const known = /** @type {readonly string[]} */ (PLATFORMS).includes(
      platform
    );

    if (platform !== '*' && !known) {
      throw invalid(`--group ${value}: unknown platform ${platform}`);
    }

    groups[platform] = eq === -1 ? value : value.slice(eq + 1);
  }

  return groups;
};
