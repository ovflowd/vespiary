import { createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

import { invalid } from '#core/errors.mjs';

/**
 * @import {
 *   FileRemote,
 *   RemoteCredentials,
 *   RunFiles,
 *   SshServer,
 * } from './types.d.ts'
 */

/**
 * The folder file-remote operations keep their temporary files in: only the
 * daemon's user can open it.
 *
 * @param {string} home - The Vespiary home
 * @returns {string} The folder
 */
export const sourcesDir = home => join(home, 'sources');

/**
 * Where keys and passwords are while something uses them. A start of the
 * daemon removes what a crash left there.
 *
 * @param {string} home - The Vespiary home
 * @returns {string} The folder
 */
export const runFilesDir = home => join(sourcesDir(home), 'run');

/**
 * The alias ssh files a remote's pinned key under, so the pin does not depend
 * on how the host or port is spelled.
 *
 * @param {Pick<FileRemote, 'id'>} remote - The remote
 * @returns {string} The alias
 */
export const hostKeyAlias = remote => `vespiary-${remote.id}`;

/**
 * The SHA-256 fingerprint of an SSH public key, as `ssh-keygen -l` shows it.
 *
 * @param {string} base64 - The key blob, base64 as in known_hosts
 * @returns {string} `SHA256:<base64 without padding>`
 */
export const fingerprintOf = base64 => {
  const digest = createHash('sha256')
    .update(Buffer.from(base64, 'base64'))
    .digest('base64')
    .replace(/=+$/u, '');

  return `SHA256:${digest}`;
};

/**
 * Writes a file only the daemon's user can read.
 *
 * @param {string} path - Where
 * @param {string} text - What
 * @param {number} [mode] - Its mode (default 0600)
 * @returns {Promise<string>} The path
 */
const privateFile = async (path, text, mode = 0o600) => {
  await writeFile(path, text, { mode, flag: 'wx' });

  return path;
};

/**
 * The smbclient authentication file: `-A` keeps the password out of argv and
 * the environment.
 *
 * @param {Pick<FileRemote, 'user' | 'domain'>} remote - The remote
 * @param {RemoteCredentials} credentials - Its password
 * @returns {string} The file's text
 */
const smbAuthText = (remote, credentials) => {
  const lines = [
    `username = ${remote.user}`,
    `password = ${credentials.password ?? ''}`,
  ];

  if (remote.domain) {
    lines.push(`domain = ${remote.domain}`);
  }

  if (lines.some(line => /[\r\n]/u.test(line))) {
    throw invalid('Samba credentials must not contain line breaks');
  }

  return `${lines.join('\n')}\n`;
};

/**
 * Removes what a run that ended without its `finally` (a crash, a kill)
 * left: the plaintext keys and passwords in `sources/run/op-*`, new keys in
 * `sources/run/vespiary-key-*`, and the trees in `sources/pulls/pull-*`. Only
 * entries last changed before `before`, the daemon's start, so an operation
 * already under way keeps its files.
 *
 * @param {string} home - The Vespiary home
 * @param {number} before - The daemon's start, in ms
 * @returns {Promise<number>} How many entries it removed
 */
export const wipeLeftoverRunFiles = async (home, before) => {
  let removed = 0;

  for (const [folder, prefix] of [
    ['run', 'op-'],
    ['run', 'vespiary-key-'],
    ['pulls', 'pull-'],
  ]) {
    const base = join(sourcesDir(home), folder);
    const names = await readdir(base).catch(() => []);

    for (const name of names) {
      const full = join(base, name);
      const info = await lstat(full).catch(() => null);

      if (name.startsWith(prefix) && info && info.mtimeMs < before) {
        await rm(full, { recursive: true, force: true });
        removed += 1;
      }
    }
  }

  return removed;
};

/**
 * Writes what one operation needs to authenticate into a fresh 0700 folder:
 * the private key or an askpass helper and its password file, the pinned
 * known_hosts, or the smbclient authentication file.
 *
 * @param {string} home - The Vespiary home
 * @param {FileRemote | SshServer} remote - The remote
 * @param {RemoteCredentials} credentials - Its secrets, in memory
 * @returns {Promise<RunFiles>} The files, and `dispose` to remove them
 */
export const writeRunFiles = async (home, remote, credentials) => {
  const base = runFilesDir(home);
  await mkdir(base, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(base, 'op-'));
  /** @type {RunFiles} */
  const files = {
    dir,
    /**
     * Removes the folder and every file in it.
     *
     * @returns {Promise<void>}
     */
    dispose: () => rm(dir, { recursive: true, force: true }),
  };

  try {
    if ('kind' in remote && remote.kind === 'smb') {
      files.smbAuth = await privateFile(
        join(dir, 'smb-auth'),
        smbAuthText(remote, credentials)
      );

      return files;
    }

    const pinned = remote.hostKey
      ? `${hostKeyAlias(remote)} ${remote.hostKey.type} ${remote.hostKey.key}\n`
      : '';
    files.knownHosts = await privateFile(join(dir, 'known_hosts'), pinned);

    if (credentials.privateKey) {
      const key = credentials.privateKey.endsWith('\n')
        ? credentials.privateKey
        : `${credentials.privateKey}\n`;
      files.key = await privateFile(join(dir, 'key'), key);
    } else if (credentials.password) {
      const secret = await privateFile(
        join(dir, 'password'),
        credentials.password
      );
      // ssh runs the askpass helper with no shell of ours around it; the
      // helper only prints the 0600 file, so the password is in no argv.
      files.askpass = await privateFile(
        join(dir, 'askpass'),
        `#!/bin/sh\nexec cat '${secret.replaceAll("'", "'\\''")}'\n`,
        0o700
      );
    }

    return files;
  } catch (error) {
    await files.dispose();
    throw error;
  }
};
