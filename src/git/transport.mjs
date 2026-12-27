import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { shellJoin } from '#core/shell.mjs';
import { gitConfigEnv } from '#executor/git.mjs';

import {
  ASKPASS_PASSWORD_ENV,
  ASKPASS_USER_ENV,
  CLI_MARGIN_MS,
  GIT_DIR,
} from './constants.mjs';
import { credentialWait } from './credential-wait.mjs';
import { rewriteConfig } from './remote.mjs';

/** @import { Transport, TransportConnection } from './types.d.ts' */

/**
 * @typedef {object} PreparedTransport
 * @property {Record<string, string>} env - Added to git's environment
 * @property {() => Promise<void>} dispose - Removes the key file, if any
 */

// git runs a credential helper as `<helper> get|store|erase` with the request
// on stdin; the credentials come from the git process's own environment,
// never from a file. Only `get` answers.
const CREDENTIAL_HELPER = `#!/bin/sh
cat >/dev/null
test "$1" = get || exit 0
printf 'username=%s\\npassword=%s\\n' "$${ASKPASS_USER_ENV}" "$${ASKPASS_PASSWORD_ENV}"
`;

/**
 * Cleans up nothing, for a credential that left no file.
 *
 * @returns {Promise<void>}
 */
const disposeNothing = async () => {};

/**
 * The daemon's own directory for git helpers, closed to everyone else.
 *
 * @param {string} home - VESPIARY_HOME
 * @returns {Promise<string>} The directory
 */
const helperDir = async home => {
  const dir = join(home, GIT_DIR);
  await mkdir(dir, { recursive: true, mode: 0o700 });

  return dir;
};

/**
 * @param {Transport} transport - Grant credential
 * @param {number} now - Local time
 * @returns {void}
 */
export const checkTransportExpiry = (transport, now) => {
  if (
    transport.kind === 'https' &&
    transport.expiresAt !== null &&
    (!Number.isSafeInteger(transport.expiresAt) ||
      transport.expiresAt <=
        now + (transport.refreshDetail ? CLI_MARGIN_MS : 0))
  ) {
    throw credentialWait(
      `git credential expired or too close to expiry${transport.refreshDetail ? `, ${transport.refreshDetail}` : ''}`
    );
  }
};

/**
 * The environment that makes the daemon's git use a grant's credential for
 * one command: a credential helper scoped to the grant's host for HTTPS (the
 * user's and the repository's helpers cleared, so the token is neither read
 * from nor stored in them, nor sent to another host a rewritten URL points
 * at), or a key file for SSH. URLs of the other transport are rewritten to
 * the account's.
 *
 * @param {string} home - VESPIARY_HOME
 * @param {Transport | null} transport - The grant's credential
 * @returns {Promise<PreparedTransport>} The environment and its cleanup
 */
export const prepareTransport = async (home, transport) => {
  if (!transport) {
    return { env: {}, dispose: disposeNothing };
  }

  const dir = await helperDir(home);
  if (transport.kind === 'https') {
    const helper = join(dir, 'credential');
    await writeFileAtomic(helper, CREDENTIAL_HELPER, { mode: 0o700 });

    checkTransportExpiry(transport, Date.now());
    const path = transport.installationPath?.replace(/\/+$/, '') ?? '';

    return {
      env: {
        [ASKPASS_USER_ENV]: transport.username,
        [ASKPASS_PASSWORD_ENV]: transport.password,
        // The empty value comes after every config file and resets the
        // helper list, so only this host's helper is left.
        ...gitConfigEnv([
          ['credential.helper', ''],
          [
            `credential.https://${transport.host}${path}.helper`,
            shellJoin([helper]),
          ],
          ...(path
            ? /** @type {[string, string][]} */ ([
                ['http.followRedirects', 'false'],
              ])
            : []),
          ...rewriteConfig(transport.host, 'https'),
        ]),
      },
      dispose: disposeNothing,
    };
  }

  const keyDir = await mkdtemp(join(dir, 'key-'));
  const keyFile = join(keyDir, 'key');
  const key = transport.privateKey.endsWith('\n')
    ? transport.privateKey
    : `${transport.privateKey}\n`;
  await writeFile(keyFile, key, { mode: 0o600 });
  // accept-new: the first connection to a host records its key in the
  // daemon's own file, and a changed key later fails the command.
  const ssh = shellJoin([
    'ssh',
    '-i',
    keyFile,
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    'IdentityAgent=none',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    `UserKnownHostsFile=${join(dir, 'known_hosts')}`,
  ]);

  return {
    env: {
      GIT_SSH_COMMAND: ssh,
      ...gitConfigEnv(rewriteConfig(transport.host, 'ssh')),
    },
    /**
     * Removes the key file and its directory.
     *
     * @returns {Promise<void>}
     */
    dispose: () => rm(keyDir, { recursive: true, force: true }),
  };
};

/**
 * Recheck ownership after preparation and keep the credential files alive
 * until the remote operation settles.
 * @template T
 * @param {string} home - Daemon home
 * @param {TransportConnection} connection - Resolved credential and ownership check
 * @param {(prepared: PreparedTransport) => Promise<T>} operation - Remote probe
 * @returns {Promise<T>} Probe result
 */
export const withPreparedTransport = async (
  home,
  { transport, checkCurrent },
  operation
) => {
  const prepared = await prepareTransport(home, transport);

  try {
    await checkCurrent?.();
    return await operation(prepared);
  } finally {
    await prepared.dispose();
  }
};
