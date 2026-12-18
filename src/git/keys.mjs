import {
  mkdir,
  mkdtempDisposable,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { invalid, unavailable } from '#core/errors.mjs';
import { minimalEnv, runCommand } from '#core/process.mjs';

import {
  GPG_SIG_CREATED,
  KEYGEN_TIMEOUT_MS,
  SIGN_TIMEOUT_MS,
} from './constants.mjs';

/** @import { HostDeps, SignResult } from './types.d.ts' */

/**
 * @typedef {object} KeyTools
 * @property {string} gpg - The gpg binary
 * @property {string} gpgconf - The gpgconf binary, to stop the agent
 * @property {string} sshKeygen - The ssh-keygen binary
 * @property {string} tmpDir - Where private temporary directories go
 */

/**
 * The binaries and temporary directory key operations use.
 *
 * @param {Partial<HostDeps>} [deps] - Overrides, for tests
 * @returns {KeyTools} The tools
 */
export const keyTools = (deps = {}) => ({
  gpg: deps.gpg ?? 'gpg',
  gpgconf: deps.gpg ? `${deps.gpg}conf` : 'gpgconf',
  sshKeygen: deps.sshKeygen ?? 'ssh-keygen',
  tmpDir: deps.tmpDir ?? tmpdir(),
});

/**
 * Runs a key tool, discarding failure diagnostics that may echo key bytes.
 *
 * @param {string} command - The binary
 * @param {string[]} args - Its arguments
 * @param {{ env?: Record<string, string>, timeoutMs?: number }} [options]
 * - Extra environment and timeout
 * @returns {Promise<{ stdout: string, stderr: string }>} Its output
 */
const run = async (command, args, options = {}) => {
  const result = await runCommand(command, args, {
    env: { ...minimalEnv(process.env), ...options.env },
    timeoutMs: options.timeoutMs ?? SIGN_TIMEOUT_MS,
  });
  if (result.code !== 0) {
    if (result.errorCode === 'ENOENT') {
      throw unavailable(`${command} is not installed on this node`);
    }

    throw invalid(
      'Key operation failed. Check the key format and that it has no passphrase.'
    );
  }

  return { stdout: result.stdout, stderr: result.stderr };
};

/**
 * The type and base64 of an SSH public key line, without its comment, to
 * compare keys.
 *
 * @param {string} line - `ssh-ed25519 AAAA... comment`
 * @returns {string} `ssh-ed25519 AAAA...`
 */
export const sshKeyBody = line =>
  line.trim().split(/\s+/).slice(0, 2).join(' ');

/**
 * Generates an ed25519 SSH key without a passphrase.
 *
 * @param {KeyTools} tools - The binaries
 * @param {string} comment - The key's comment
 * @returns {Promise<{ privateKey: string, publicKey: string }>} The pair
 */
export const generateSshKey = async (tools, comment) => {
  await using dir = await mkdtempDisposable(
    join(tools.tmpDir, 'vespiary-key-')
  );
  const file = join(dir.path, 'key');
  await run(
    tools.sshKeygen,
    ['-q', '-t', 'ed25519', '-N', '', '-C', comment, '-f', file],
    { timeoutMs: KEYGEN_TIMEOUT_MS }
  );
  const privateKey = await readFile(file, 'utf8');
  const publicKey = await readFile(`${file}.pub`, 'utf8');

  return { privateKey, publicKey: publicKey.trim() };
};

/**
 * The public key of an SSH private key, which must have no passphrase: the
 * daemon signs without anyone to type it.
 *
 * @param {KeyTools} tools - The binaries
 * @param {string} privateKey - The OpenSSH or PEM private key
 * @returns {Promise<string>} The public key line
 */
export const sshPublicKeyOf = async (tools, privateKey) => {
  await using dir = await mkdtempDisposable(
    join(tools.tmpDir, 'vespiary-key-')
  );
  const file = join(dir.path, 'key');
  await writeFile(
    file,
    privateKey.endsWith('\n') ? privateKey : `${privateKey}\n`,
    {
      mode: 0o600,
    }
  );
  const { stdout } = await run(tools.sshKeygen, ['-y', '-P', '', '-f', file]);

  return stdout.trim();
};

/**
 * Signs a payload in the `git` namespace with an SSH private key.
 *
 * @param {KeyTools} tools - The binaries
 * @param {{ privateKey: string, publicKey: string, data: Buffer }} input - The
 * key pair and the payload
 * @returns {Promise<SignResult>} The armored signature
 */
export const signSsh = async (tools, { privateKey, publicKey, data }) => {
  await using dir = await mkdtempDisposable(
    join(tools.tmpDir, 'vespiary-sign-')
  );
  const keyFile = join(dir.path, 'key');
  const dataFile = join(dir.path, 'data');
  await writeFile(
    keyFile,
    privateKey.endsWith('\n') ? privateKey : `${privateKey}\n`,
    {
      mode: 0o600,
    }
  );
  // OpenSSH 8.2 wants the public half next to the key for -Y sign.
  await writeFile(`${keyFile}.pub`, `${publicKey.trim()}\n`, { mode: 0o600 });
  await writeFile(dataFile, data, { mode: 0o600 });
  await run(tools.sshKeygen, [
    '-q',
    '-Y',
    'sign',
    '-n',
    'git',
    '-f',
    keyFile,
    dataFile,
  ]);
  const signature = await readFile(`${dataFile}.sig`, 'utf8');

  return { signature, status: null };
};

/**
 * Runs gpg in a throwaway home, stopping its agent afterwards.
 *
 * @template T
 * @param {KeyTools} tools - The binaries
 * @param {(gpg: (args: string[], timeoutMs?: number) => Promise<{ stdout: string, stderr: string }>, dir: string) => Promise<T>} fn
 * - What to do with gpg and a private directory
 * @returns {Promise<T>} What `fn` returned
 */
const withGpgHome = async (tools, fn) => {
  await using dir = await mkdtempDisposable(
    join(tools.tmpDir, 'vespiary-gpg-')
  );
  const home = join(dir.path, 'home');
  await mkdir(home, { mode: 0o700 });
  /**
   * Runs gpg in the throwaway home, never prompting.
   *
   * @param {string[]} args - gpg's arguments
   * @param {number} [timeoutMs] - Longer than signing's timeout
   * @returns {Promise<{ stdout: string, stderr: string }>} Its output
   */
  const gpg = (args, timeoutMs) =>
    run(
      tools.gpg,
      [
        '--batch',
        '--no-tty',
        '--homedir',
        home,
        '--pinentry-mode',
        'loopback',
        '--passphrase',
        '',
        ...args,
      ],
      { timeoutMs }
    );
  try {
    const result = await fn(gpg, dir.path);

    return result;
  } finally {
    await runCommand(tools.gpgconf, ['--homedir', home, '--kill', 'all'], {
      env: minimalEnv(process.env),
      timeoutMs: SIGN_TIMEOUT_MS,
    });
  }
};

/**
 * Fingerprints in `--with-colons` output.
 *
 * @param {string} colons - gpg's machine-readable listing
 * @returns {string[]} The fingerprints, upper case, primary keys first
 */
const fingerprints = colons =>
  colons
    .split('\n')
    .filter(line => line.startsWith('fpr:'))
    .map(line => (line.split(':')[9] ?? '').toUpperCase())
    .filter(Boolean);

/**
 * Generates an ed25519 OpenPGP signing key without a passphrase.
 *
 * @param {KeyTools} tools - The binaries
 * @param {{ name: string, email: string }} uid - Whose key it is
 * @returns {Promise<{ privateKey: string, publicKey: string, keyId: string }>}
 * The armored keys and the fingerprint
 */
export const generateGpgKey = (tools, uid) =>
  withGpgHome(tools, async gpg => {
    await gpg(
      [
        '--quick-gen-key',
        `${uid.name} <${uid.email}>`,
        'ed25519',
        'sign',
        'never',
      ],
      KEYGEN_TIMEOUT_MS
    );
    const listing = await gpg(['--list-secret-keys', '--with-colons']);
    const keyId = fingerprints(listing.stdout)[0];
    if (!keyId) {
      throw invalid('gpg made no key');
    }

    const secret = await gpg(['--armor', '--export-secret-keys', keyId]);
    const pub = await gpg(['--armor', '--export', keyId]);

    return { privateKey: secret.stdout, publicKey: pub.stdout.trim(), keyId };
  });

/**
 * Reads an imported OpenPGP secret key: its fingerprint and public key, and
 * checks it signs without a passphrase.
 *
 * @param {KeyTools} tools - The binaries
 * @param {string} privateKey - The armored secret key
 * @returns {Promise<{ publicKey: string, keyId: string }>} The public key and
 * fingerprint
 */
export const inspectGpgKey = (tools, privateKey) =>
  withGpgHome(tools, async (gpg, dir) => {
    const file = join(dir, 'secret.asc');
    await writeFile(file, privateKey, { mode: 0o600 });
    await gpg(['--import', file]);
    const listing = await gpg(['--list-secret-keys', '--with-colons']);
    const keyId = fingerprints(listing.stdout)[0];
    if (!keyId) {
      throw invalid('that is not an OpenPGP secret key');
    }

    const probe = join(dir, 'probe');
    await writeFile(probe, 'vespiary key check\n');
    try {
      await gpg([
        '--local-user',
        keyId,
        '--detach-sign',
        '--output',
        `${probe}.sig`,
        probe,
      ]);
    } catch (error) {
      throw invalid(
        'the key cannot sign without a passphrase: remove it first (gpg --passwd)',
        undefined,
        error
      );
    }

    const pub = await gpg(['--armor', '--export', keyId]);

    return { publicKey: pub.stdout.trim(), keyId };
  });

/**
 * Signs a payload with an OpenPGP key and returns what gpg would give git: the
 * armored signature and the status lines.
 *
 * @param {KeyTools} tools - The binaries
 * @param {{ privateKey: string, keyId: string, data: Buffer }} input - The
 * key, its fingerprint and the payload
 * @returns {Promise<SignResult>} The signature and status lines
 */
export const signGpg = (tools, { privateKey, keyId, data }) =>
  withGpgHome(tools, async (gpg, dir) => {
    const keyFile = join(dir, 'secret.asc');
    const dataFile = join(dir, 'data');
    await writeFile(keyFile, privateKey, { mode: 0o600 });
    await writeFile(dataFile, data, { mode: 0o600 });
    await gpg(['--import', keyFile]);
    const { stderr } = await gpg([
      '--status-fd',
      '2',
      '--local-user',
      keyId,
      '--armor',
      '--detach-sign',
      '--output',
      `${dataFile}.asc`,
      dataFile,
    ]);
    const status = stderr
      .split('\n')
      .filter(line => line.startsWith('[GNUPG:] '))
      .join('\n');
    if (!status.includes(GPG_SIG_CREATED)) {
      throw invalid('gpg did not sign');
    }

    const signature = await readFile(`${dataFile}.asc`, 'utf8');

    return { signature, status: `${status}\n` };
  });

/**
 * The fingerprints of armored public keys, to compare with a profile's.
 *
 * @param {KeyTools} tools - The binaries
 * @param {string[]} armored - Armored public keys
 * @returns {Promise<string[]>} Every fingerprint, subkeys included
 */
export const gpgFingerprints = (tools, armored) =>
  withGpgHome(tools, async (gpg, dir) => {
    /** @type {string[]} */
    const found = [];
    for (const [index, key] of armored.entries()) {
      const file = join(dir, `key-${index}.asc`);
      await writeFile(file, key);
      try {
        const { stdout } = await gpg(['--show-keys', '--with-colons', file]);
        found.push(...fingerprints(stdout));
      } catch {
        // A key gpg cannot read is not ours.
      }
    }

    return found;
  });
