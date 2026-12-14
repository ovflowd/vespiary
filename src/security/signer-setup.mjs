import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { invalid } from '#core/errors.mjs';
import { writeFileAtomic } from '#core/fs.mjs';
import { execFileAsync, minimalEnv } from '#core/process.mjs';
import {
  CLI_ENTRY,
  shellJoin,
  shellQuote,
  systemdQuote,
} from '#core/shell.mjs';

import { ACCOUNT_NAME, SIGNER_DEFAULTS } from './constants.mjs';

/** @import { SigningKey } from './types.d.ts' */

/**
 * Whether a file exists.
 *
 * @param {string} path - The file
 * @returns {Promise<boolean>} True when `stat` finds it
 */
const exists = async path => {
  try {
    await stat(path);

    return true;
  } catch {
    return false;
  }
};

/**
 * The public half of a key: `key.pub` when it is there, else derived from the
 * key and written next to it.
 *
 * @param {string} keyFile - The private key
 * @param {string} sshKeygen - The ssh-keygen binary
 * @returns {Promise<string>} The public key line
 */
const readPublicKey = async (keyFile, sshKeygen) => {
  try {
    return await readFile(`${keyFile}.pub`, 'utf8');
  } catch {
    const { stdout } = await execFileAsync(sshKeygen, ['-y', '-f', keyFile], {
      env: minimalEnv(process.env),
    });
    await writeFile(`${keyFile}.pub`, stdout, { mode: 0o644 });

    return stdout;
  }
};

/**
 * Creates the signing key if missing (run as the signer user or root) and
 * returns the public key. OpenSSH 8.2 needs `key.pub` next to the key for
 * `-Y sign`, so it is (re)derived when absent.
 *
 * @param {{ keyDir?: string, comment?: string, sshKeygen?: string }} [options]
 * - Where the key lives, its comment, and the ssh-keygen binary
 * @returns {Promise<SigningKey>} The key file, its public key, and whether it
 * was just created
 */
export const ensureSigningKey = async (options = {}) => {
  const keyDir = options.keyDir ?? SIGNER_DEFAULTS.keyDir;
  const sshKeygen = options.sshKeygen ?? 'ssh-keygen';
  const keyFile = join(keyDir, 'key');
  await mkdir(keyDir, { recursive: true, mode: 0o700 });
  const found = await exists(keyFile);
  if (!found) {
    const comment = options.comment ?? 'vespiary commit signing';
    await execFileAsync(
      sshKeygen,
      ['-q', '-t', 'ed25519', '-N', '', '-C', comment, '-f', keyFile],
      { env: minimalEnv(process.env) }
    );
  }

  await chmod(keyFile, 0o600);
  const publicKey = await readPublicKey(keyFile, sshKeygen);

  return { keyFile, publicKey: publicKey.trim(), created: !found };
};

/**
 * `allowed_signers` line for `gpg.ssh.allowedSignersFile`, so
 * `git log --show-signature` can verify.
 *
 * @param {string} email - The committer's email address
 * @param {string} publicKey - The signer's public key
 * @returns {string} The line, with its newline
 */
export const allowedSignersLine = (email, publicKey) => {
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) {
    throw invalid(`not an email address: ${email}`);
  }

  return `${email} namespaces="git" ${publicKey.trim()}\n`;
};

/**
 * Writes the `gpg.ssh.program` wrapper: git runs that setting as one
 * executable, so `vespiary sign` needs a file.
 *
 * @param {object} options - The wrapper
 * @param {string} options.path - Where to write it
 * @param {string} [options.socket] - The signer's socket, when not the default
 * @param {string} [options.nodePath] - The Node.js binary
 * @param {string} [options.cliPath] - The Vespiary CLI entry
 * @returns {Promise<string>} The wrapper's path
 */
export const writeSignProgram = async ({
  path,
  socket,
  nodePath = process.execPath,
  cliPath = CLI_ENTRY,
}) => {
  const command = shellJoin([nodePath, cliPath, 'sign']);
  const env = socket ? `VESPIARY_SIGNER_SOCKET=${shellQuote(socket)} ` : '';
  await writeFileAtomic(path, `#!/bin/sh\n${env}exec ${command} "$@"\n`, {
    mode: 0o755,
  });

  return path;
};

/**
 * git configuration (key, value pairs) that makes a repository sign through the
 * signer. `signingKey` is a public key file or, as git also accepts, the key
 * itself prefixed with `key::`.
 *
 * @param {{ program: string, signingKey: string, allowedSignersFile?: string }}
 * options - The wrapper, the key and the allowed signers file
 * @returns {[string, string][]} The configuration
 */
export const signerGitConfig = ({
  program,
  signingKey,
  allowedSignersFile,
}) => {
  /** @type {[string, string][]} */
  const config = [
    ['gpg.format', 'ssh'],
    ['gpg.ssh.program', program],
    ['user.signingkey', signingKey],
    ['commit.gpgsign', 'true'],
    ['tag.gpgsign', 'true'],
  ];
  if (allowedSignersFile) {
    config.push(['gpg.ssh.allowedSignersFile', allowedSignersFile]);
  }

  return config;
};

/**
 * systemd unit for the signer (Linux bare metal and VMs). The signer runs as
 * its own user with the daemon's group, so the socket (0660) is reachable by
 * the daemon and its agents while the key directory (0700) is not.
 *
 * @param
 * {{ user?: string, group: string, keyDir?: string, socket?: string, nodePath?: string, cliPath?: string }}
 * options - The unit's account, locations and binaries
 * @returns {string} The unit file
 */
export const renderSignerUnit = options => {
  const user = options.user ?? SIGNER_DEFAULTS.user;
  const keyDir = options.keyDir ?? SIGNER_DEFAULTS.keyDir;
  const socket = options.socket ?? SIGNER_DEFAULTS.socket;
  if (!ACCOUNT_NAME.test(user) || !ACCOUNT_NAME.test(options.group)) {
    throw invalid('user and group must be plain system account names');
  }

  if (!keyDir.startsWith('/var/lib/') || !socket.startsWith('/run/')) {
    throw invalid(
      'the key directory must be under /var/lib and the socket under /run'
    );
  }

  const keyFile = join(keyDir, 'key');
  const exec = [
    options.nodePath ?? process.execPath,
    options.cliPath ?? CLI_ENTRY,
    'signer',
    'serve',
    '--socket',
    socket,
    '--key',
    keyFile,
  ];

  return [
    '[Unit]',
    'Description=Vespiary commit signer (holds the signing key; agents only get signatures)',
    `ConditionPathExists=${keyFile}`,
    '',
    '[Service]',
    'Type=simple',
    `User=${user}`,
    `Group=${options.group}`,
    `ExecStart=${exec.map(systemdQuote).join(' ')}`,
    `StateDirectory=${keyDir.slice('/var/lib/'.length)}`,
    'StateDirectoryMode=0700',
    `RuntimeDirectory=${dirname(socket).slice('/run/'.length)}`,
    'RuntimeDirectoryMode=0750',
    'UMask=0077',
    'Restart=on-failure',
    'NoNewPrivileges=yes',
    'PrivateTmp=yes',
    'ProtectSystem=strict',
    'ProtectHome=read-only',
    'PrivateDevices=yes',
    'ProtectKernelTunables=yes',
    'ProtectControlGroups=yes',
    'RestrictAddressFamilies=AF_UNIX',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
};
