import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { buffer as readAll } from 'node:stream/consumers';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { exitStatus } from '#core/process.mjs';
import { scrubText } from '#core/scrub.mjs';
import { CLI_ENTRY, shellJoin } from '#core/shell.mjs';

import { GPG_SIG_CREATED, SIGN_TIMEOUT_MS } from './constants.mjs';

/** @import { FetchLike } from './types.d.ts' */

/**
 * @typedef {object} GitSignOptions
 * @property {string[]} args - What git passed
 * @property {NodeJS.ProcessEnv} env - Carries VESPIARY_URL and VESPIARY_TOKEN,
 * and VESPIARY_LEASE for a commit the executor makes itself
 * @property {NodeJS.ReadableStream} stdin - The payload, for OpenPGP
 * @property {NodeJS.WritableStream} stdout - The OpenPGP signature
 * @property {NodeJS.WritableStream} stderr - Status lines and errors
 * @property {FetchLike} [fetch] - Reaches the daemon (tests pass a fake)
 */

/**
 * Whether git asks gpg to make a detached signature: `-bsau <key>` or its
 * long form.
 *
 * @param {string[]} args - gpg's arguments
 * @returns {boolean} True for a signing request
 */
const isGpgSign = args =>
  args.some(arg => /^-[a-z]*b[a-z]*s|^-[a-z]*s[a-z]*b/.test(arg)) ||
  (args.includes('--detach-sign') && !args.includes('--verify'));

/**
 * Runs the real tool for what needs no secret (verifying a signature).
 *
 * @param {string} command - ssh-keygen or gpg
 * @param {string[]} args - Its arguments
 * @param {GitSignOptions} options - The environment and stderr
 * @returns {Promise<number>} Its exit code
 */
const passThrough = (command, args, options) => {
  const child = spawn(command, args, { stdio: 'inherit', env: options.env });

  return exitStatus(child, error => {
    options.stderr.write(
      `vespiary git-sign: cannot run ${command}: ${error.message}\n`
    );
  });
};

/**
 * Reject additional output before writing anything to Git.
 *
 * @param {{signature?:unknown,status?:unknown}} body - Untrusted response
 * @param {string} format - Requested signature format
 * @param {string} token - Job credential
 * @returns {void}
 */
const validateSignature = (body, format, token) => {
  const { signature, status } = body ?? {};
  const ssh = format === 'ssh';
  const armor = ssh
    ? /^-----BEGIN SSH SIGNATURE-----\n(?:[A-Za-z0-9+/]{1,76}={0,2}\n)+-----END SSH SIGNATURE-----\n?$/
    : /^-----BEGIN PGP SIGNATURE-----\n\n(?:[A-Za-z0-9+/]{1,76}={0,2}\n)+(?:=[A-Za-z0-9+/]{4}\n)?-----END PGP SIGNATURE-----\n?$/;
  if (
    typeof signature !== 'string' ||
    signature.length > 65536 ||
    signature.includes(token) ||
    !armor.test(signature)
  ) {
    throw new Error(
      ssh
        ? 'the daemon did not return an SSH signature'
        : 'invalid OpenPGP signature'
    );
  }
  if (
    !ssh &&
    (typeof status !== 'string' ||
      status.includes(token) ||
      !GPG_SIG_CREATED.test(status))
  ) {
    throw new Error('invalid OpenPGP signing status');
  }
};

/**
 * Asks the daemon to sign a payload for this job.
 *
 * @param {GitSignOptions} options - The environment and fetch
 * @param {{ format: 'ssh' | 'openpgp', data: Buffer }} request - What to sign
 * @returns {Promise<{ signature: string, status: string | null }>} The
 * signature
 */
const requestSignature = async (options, request) => {
  const url = options.env.VESPIARY_URL;
  const token = options.env.VESPIARY_TOKEN;
  if (!url || !token) {
    throw new Error(
      'VESPIARY_URL and VESPIARY_TOKEN are not set: this job cannot sign'
    );
  }

  const fetchFn = options.fetch ?? ((target, init) => fetch(target, init));
  const response = await fetchFn(`${url.replace(/\/+$/, '')}/api/v1/git/sign`, {
    redirect: 'error',
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      format: request.format,
      data: request.data.toString('base64'),
      // Only the executor's own commit has it, never an agent's.
      leaseToken: options.env.VESPIARY_LEASE || undefined,
    }),
    signal: AbortSignal.timeout(SIGN_TIMEOUT_MS * 2),
  });
  const body = await response.json();
  if (!response.ok) {
    throw new Error(
      scrubText(
        String(body?.error?.message ?? `HTTP ${response.status}`),
        300,
        token
      )
    );
  }

  validateSignature(body, request.format, token);
  return body;
};

/**
 * `vespiary git-sign`, git's `gpg.ssh.program` and `gpg.program` for profiles
 * whose key Vespiary holds. A signing request goes to the daemon with the
 * job's own token and the signature comes back; verification runs the real
 * ssh-keygen or gpg, which needs no secret.
 *
 * @param {GitSignOptions} options - The invocation
 * @returns {Promise<number>} The exit code
 */
export const runGitSign = async options => {
  const { args } = options;
  try {
    if (args[0] === '-Y') {
      if (args[1] !== 'sign') {
        const code = await passThrough('ssh-keygen', args, options);

        return code;
      }

      const buffer = args.at(-1);
      if (!buffer || buffer.startsWith('-')) {
        throw new Error('missing the file to sign');
      }

      const data = await readFile(buffer);
      const result = await requestSignature(options, { format: 'ssh', data });

      // git names the buffer with a fresh temp name and reads `<buffer>.sig`
      // back, so the file never exists yet: `wx` refuses anything already
      // there, a planted symlink included, rather than writing through it.
      await writeFile(`${buffer}.sig`, result.signature, {
        mode: 0o644,
        flag: 'wx',
      });

      return 0;
    }

    if (!isGpgSign(args)) {
      const code = await passThrough('gpg', args, options);

      return code;
    }

    const data = await readAll(options.stdin);
    const result = await requestSignature(options, { format: 'openpgp', data });
    options.stdout.write(result.signature);
    options.stderr.write(result.status ?? '');

    return 0;
  } catch (error) {
    options.stderr.write(
      `vespiary git-sign: ${scrubText(error instanceof Error ? error.message : String(error), 300, options.env.VESPIARY_TOKEN)}\n`
    );

    return 1;
  }
};

/**
 * Writes the program git runs to sign: git takes one executable, so
 * `vespiary git-sign` needs a file.
 *
 * @param {object} options - The wrapper
 * @param {string} options.path - Where to write it
 * @param {string} [options.nodePath] - The Node.js binary
 * @param {string} [options.cliPath] - The Vespiary CLI entry
 * @returns {Promise<string>} The wrapper's path
 */
export const writeGitSignProgram = async ({
  path,
  nodePath = process.execPath,
  cliPath = CLI_ENTRY,
}) => {
  const command = shellJoin([nodePath, cliPath, 'git-sign']);
  await writeFileAtomic(path, `#!/bin/sh\nexec ${command} "$@"\n`, {
    mode: 0o755,
  });

  return path;
};
