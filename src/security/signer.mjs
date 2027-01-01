/**
 * Commit-signing custody. The private key lives only in a directory owned by a
 * dedicated system user, which runs `vespiary signer serve`; agents and the
 * daemon reach the signer through a unix socket and get signatures back, never
 * the key. ssh-agent cannot do this: it refuses clients of other uids.
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmod,
  mkdir,
  mkdtempDisposable,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buffer as readAll } from 'node:stream/consumers';

import { invalid, unavailable } from '#core/errors.mjs';
import { execFileAsync, exitStatus, minimalEnv } from '#core/process.mjs';

import {
  MAX_CONCURRENT_SIGNS,
  MAX_SIGN_BYTES,
  SIGN_CLIENT_SLACK_MS,
  SIGN_NAMESPACE,
  SIGN_TIMEOUT_MS,
  SIGNATURE_PREFIX,
  SIGNER_DEFAULTS,
  SIGNER_SOCKET_MODE,
} from './constants.mjs';

/** @import { Socket } from 'node:net' */
/** @import { Logger } from 'pino' */
/** @import { SignerServer, SignerStatus } from './types.d.ts' */

/**
 * Signs `data` with the key in the `git` namespace by running
 * `ssh-keygen -Y sign` on a private temporary copy.
 *
 * @param {Buffer} data - The bytes to sign
 * @param {{ keyFile: string, sshKeygen: string }} signer - The key and the
 * ssh-keygen binary
 * @returns {Promise<Buffer>} The armored signature
 */
const sign = async (data, { keyFile, sshKeygen }) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vespiary-sign-'));
  const file = join(dir.path, 'data');
  await writeFile(file, data, { mode: 0o600 });
  await execFileAsync(
    sshKeygen,
    ['-q', '-Y', 'sign', '-n', SIGN_NAMESPACE, '-f', keyFile, file],
    { timeout: SIGN_TIMEOUT_MS, env: minimalEnv(process.env) }
  );

  // Awaited before the folder goes: nobody handles a failure meanwhile, and
  // Node ends the process on one that nobody handles.
  const signature = await readFile(`${file}.sig`);

  return signature;
};

/**
 * A warning sink: the logger when there is one, else one line on stderr.
 *
 * @param {{ log?: Logger, stderr?: NodeJS.WritableStream }} sinks - Where
 * warnings go
 * @returns {(message: string, error?: unknown) => void} The warning function
 */
const createWarn =
  ({ log, stderr }) =>
  (message, error) => {
    if (log) {
      log.warn({ err: error }, message);

      return;
    }

    const cause = error instanceof Error ? `: ${error.message}` : '';
    stderr?.write(`vespiary signer: ${message}${cause}\n`);
  };

/**
 * Handles one client: reads the bytes to sign until it half-closes, then
 * answers with the signature, or closes without data on failure.
 *
 * @param {Socket} socket - The client's connection
 * @param {object} options - How to sign
 * @param {number} options.maxBytes - The largest request accepted
 * @param {(data: Buffer) => Promise<Buffer>} options.sign - Signs the request
 * @param {(message: string, error?: unknown) => void} options.warn - Reports a
 * failure
 * @returns {void}
 */
const serveClient = (socket, { maxBytes, sign: signData, warn }) => {
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  socket.on('data', chunk => {
    size += chunk.length;

    if (size > maxBytes) {
      warn(`request of ${size} bytes is too large`);
      socket.destroy();

      return;
    }

    chunks.push(/** @type {Buffer} */ (chunk));
  });
  socket.on('end', async () => {
    try {
      const signature = await signData(Buffer.concat(chunks));
      socket.end(signature);
    } catch (error) {
      warn('ssh-keygen failed', error);
      socket.end();
    }
  });
};

/**
 * Serves signatures over a unix socket: a client writes the bytes to sign and
 * half-closes, the server answers with an SSH signature in the `git` namespace
 * (fixed: a client cannot pick another namespace) or closes without data on
 * failure. Who may connect is decided by the socket's mode and directory (Node
 * cannot read peer credentials), so run it as the signer user with the daemon's
 * group (see `renderSignerUnit`).
 *
 * @param {object} options - Where to listen and how to sign
 * @param {string} [options.socket] - The socket path (default:
 * `VESPIARY_SIGNER_SOCKET`, then the built-in one)
 * @param {string} [options.keyFile] - The private key, readable only by the
 * signer user
 * @param {number} [options.socketMode] - Default rw for owner and group, so the
 * daemon's group can connect
 * @param {string} [options.sshKeygen] - The ssh-keygen binary
 * @param {number} [options.maxBytes] - The largest request accepted
 * @param {NodeJS.ProcessEnv} [options.env] - The environment the socket default
 * comes from
 * @param {NodeJS.WritableStream} [options.stderr] - One line per failure, when
 * no logger is given
 * @param {Logger} [options.log] - The logger
 * @returns {Promise<SignerServer>} The listening server
 */
export const serveSigner = async ({
  socket: socketOption,
  keyFile = join(SIGNER_DEFAULTS.keyDir, 'key'),
  socketMode = SIGNER_SOCKET_MODE,
  sshKeygen = 'ssh-keygen',
  maxBytes = MAX_SIGN_BYTES,
  env = process.env,
  stderr,
  log,
}) => {
  const socketPath =
    socketOption ?? env.VESPIARY_SIGNER_SOCKET ?? SIGNER_DEFAULTS.socket;
  const warn = createWarn({ log, stderr });
  await stat(keyFile);
  await mkdir(dirname(socketPath), { recursive: true, mode: 0o750 });
  await rm(socketPath, { force: true });
  /**
   * Signs one request with the configured key.
   *
   * @param {Buffer} data - The bytes to sign
   * @returns {Promise<Buffer>} The signature
   */
  const signWithKey = data => sign(data, { keyFile, sshKeygen });
  let active = 0;
  const server = createServer({ allowHalfOpen: true }, socket => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(SIGN_TIMEOUT_MS, () => socket.destroy());

    if (active >= MAX_CONCURRENT_SIGNS) {
      socket.end();

      return;
    }

    active++;
    socket.once('close', () => {
      active--;
    });
    serveClient(socket, { maxBytes, sign: signWithKey, warn });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  await chmod(socketPath, socketMode);
  log?.info({ socket: socketPath }, 'signer listening');
  /**
   * Stops accepting connections and settles once the open ones have ended.
   *
   * @returns {Promise<void>}
   */
  const close = () => server[Symbol.asyncDispose]();

  return { socket: socketPath, close, [Symbol.asyncDispose]: close };
};

/**
 * Sends a buffer to the signer and returns the signature.
 *
 * @param {string} socketPath - The signer's socket
 * @param {Buffer} data - The bytes to sign
 * @returns {Promise<Buffer>} The armored signature
 */
export const requestSignature = async (socketPath, data) => {
  const socket = createConnection({ path: socketPath, allowHalfOpen: true });
  socket.setTimeout(SIGN_TIMEOUT_MS + SIGN_CLIENT_SLACK_MS, () => {
    socket.destroy(new Error('signer timed out'));
  });
  await once(socket, 'connect');
  socket.end(data);

  const signature = await readAll(socket);

  if (!signature.toString('latin1').startsWith(SIGNATURE_PREFIX)) {
    throw unavailable(
      `signer at ${socketPath} returned no signature (is vespiary-signer running?)`
    );
  }

  return signature;
};

/**
 * Whether the signer answers on its socket, for `vespiary signer status` and
 * the dashboard.
 *
 * @param {{ socket?: string }} [options] - The socket (default: the built-in
 * one)
 * @returns {Promise<SignerStatus>} Whether it answers, and why not
 */
export const signerStatus = async (options = {}) => {
  const socketPath = options.socket ?? SIGNER_DEFAULTS.socket;
  try {
    const info = await stat(socketPath);
    if (!info.isSocket()) {
      return { socket: socketPath, reachable: false, detail: 'not a socket' };
    }
  } catch {
    return {
      socket: socketPath,
      reachable: false,
      detail: 'socket missing (signer not running)',
    };
  }

  try {
    await requestSignature(
      socketPath,
      Buffer.from('vespiary signer status probe\n')
    );

    return { socket: socketPath, reachable: true, detail: 'ok' };
  } catch (error) {
    return {
      socket: socketPath,
      reachable: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
};

/**
 * Runs the real ssh-keygen for the operations that need no secret.
 *
 * @param {object} options - The invocation
 * @param {string[]} options.args - ssh-keygen's arguments
 * @param {string} options.sshKeygen - The ssh-keygen binary
 * @param {NodeJS.ProcessEnv} options.env - Its environment
 * @param {NodeJS.WritableStream} options.stderr - Where a start failure is
 * reported
 * @returns {Promise<number>} Its exit code
 */
const runSshKeygen = ({ args, sshKeygen, env, stderr }) => {
  const child = spawn(sshKeygen, args, { stdio: 'inherit', env });

  return exitStatus(child, error => {
    stderr.write(`vespiary sign: cannot run ${sshKeygen}: ${error.message}\n`);
  });
};

/**
 * The file git asks to sign, checked against what the signer allows.
 *
 * @param {string[]} args - The `-Y sign` arguments
 * @returns {string} The buffer file
 */
const bufferToSign = args => {
  const buffer = args.at(-1);
  if (args.length < 3 || !buffer || buffer.startsWith('-')) {
    throw invalid('missing the file to sign');
  }

  if (args.includes('-n') && args[args.indexOf('-n') + 1] !== SIGN_NAMESPACE) {
    throw invalid('the signer only signs the git namespace');
  }

  return buffer;
};

/**
 * `vespiary sign`, used as git's `gpg.ssh.program`. `-Y sign` goes to the
 * signer socket (`VESPIARY_SIGNER_SOCKET`) and writes `<buffer>.sig` like
 * ssh-keygen would; every other ssh-keygen operation (verify, find-principals,
 * check-novalidate) runs the real ssh-keygen, which needs no secret.
 *
 * @param {object} options - The invocation
 * @param {string[]} options.args - The arguments git passes (`-Y sign -n git -f
 * <key> <buffer>`)
 * @param {string} [options.socket] - The signer's socket
 * @param {string} [options.sshKeygen] - The ssh-keygen binary
 * @param {NodeJS.ProcessEnv} [options.env] - The environment
 * @param {NodeJS.WritableStream} [options.stderr] - Where errors go
 * @returns {Promise<number>} The exit code
 */
export const runSign = async ({
  args,
  socket,
  sshKeygen = 'ssh-keygen',
  env = process.env,
  stderr = process.stderr,
}) => {
  if (args[0] !== '-Y' || args[1] !== 'sign') {
    return runSshKeygen({ args, sshKeygen, env, stderr });
  }

  try {
    const buffer = bufferToSign(args);
    const data = await readFile(buffer);
    const signature = await requestSignature(
      socket ?? env.VESPIARY_SIGNER_SOCKET ?? SIGNER_DEFAULTS.socket,
      data
    );
    await writeFile(`${buffer}.sig`, signature, { mode: 0o644 });

    return 0;
  } catch (error) {
    stderr.write(
      `vespiary sign: ${error instanceof Error ? error.message : String(error)}\n`
    );

    return 1;
  }
};
