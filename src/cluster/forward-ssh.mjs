import { spawn } from 'node:child_process';

import { SECOND_MS } from '#core/constants.mjs';
import { scrubText } from '#core/scrub.mjs';
import { ownCommand, startError } from '#core/umask.mjs';
import { writeRunFiles } from '#sources/credentials.mjs';
import { isHostKeyFailure, sshEnv, sshOptions } from '#sources/ssh.mjs';
import { createSourceTools } from '#sources/tools.mjs';

import { FORWARD_PORT } from './constants.mjs';

/** @import { ChildProcess, ChildProcessWithoutNullStreams } from 'node:child_process' */
/** @import { StartedProgram } from '#core/umask.mjs' */
/** @import { Forward } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/**
 * @typedef {object} Outcome
 * @property {boolean} ready - Whether the machine reached this primary
 * @property {string} stderr - What ssh said until it ended
 * @property {boolean} missing - Whether this primary has no ssh
 */

/**
 * @typedef {object} ConnectOptions
 * @property {string} [socket] - Where what arrives at the machine's port goes.
 * Without one the connection takes no port, and ends once it is up
 * @property {AbortSignal} signal - Ends the connection
 * @property {() => Promise<void>} onReady - What to do once it is up
 */

/** How long a try may take until the machine's side runs. */
const READY_MS = 30 * SECOND_MS;

/** How much of ssh's output to keep. */
const OUTPUT_CHARS = 2000;

/** How much of a complaint of ssh people get to read. */
const REASON_CHARS = 200;

/**
 * What differs from the usual options. A dead line is noticed after 15 seconds
 * and a try gives up after 10: a node stops its jobs when it did not reach its
 * primary for 47.
 */
const OPTIONS = [
  'ClearAllForwardings=no',
  'ExitOnForwardFailure=yes',
  'ServerAliveInterval=5',
  'ServerAliveCountMax=2',
  'ConnectTimeout=10',
].flatMap(option => ['-o', option]);

const PORT_REFUSED = /remote port forwarding failed/i;
const KEY_REFUSED = /permission denied|too many authentication failures/i;

/**
 * Whether only a person can mend what ended a try: the machine does not let
 * Vespiary's key in, or is another one by now.
 *
 * @param {Outcome} outcome - How the try ended
 * @returns {boolean} True when trying again soon does not help
 */
export const needsPerson = ({ ready, stderr }) =>
  !ready && (isHostKeyFailure(stderr) || KEY_REFUSED.test(stderr));

/**
 * Why a machine does not reach this primary and what to do about it, for
 * people. The dashboard shows the command for adding it again next to this.
 *
 * @param {Forward} forward - The connection
 * @param {Outcome} outcome - How the last try ended
 * @returns {string} A few short sentences
 */
export const explain = ({ target }, { ready, stderr, missing }) => {
  if (missing) {
    return 'This primary has no ssh command. Install the OpenSSH client on it.';
  }

  if (ready) {
    return 'The connection broke. The primary is trying again.';
  }

  if (isHostKeyFailure(stderr)) {
    return "The machine's SSH key changed, so nothing was sent. Something else may answer at its address. If you set the machine up anew, add it again over SSH and remove this node.";
  }

  if (KEY_REFUSED.test(stderr)) {
    return `The machine refused Vespiary's key. Its line is missing in the authorized_keys file of ${target.user}, or sshd does not let ${target.user} sign in with a key. If this worked before, add the machine again over SSH.`;
  }

  if (PORT_REFUSED.test(stderr)) {
    return `The machine did not give the primary port ${FORWARD_PORT}. Something else there uses it, or its sshd allows no port forwarding (AllowTcpForwarding, DisableForwarding).`;
  }

  const complaint = stderr.trim().split('\n').at(-1) ?? '';
  const reason = scrubText(
    complaint.replace(/^ssh: (connect to host \S+ port \d+: )?/, ''),
    REASON_CHARS
  );

  return `The machine does not answer the primary${reason && ` (${reason})`}. Is it on, and can the primary open this address? If the address changed, add the machine again over SSH.`;
};

/**
 * Follows a running ssh. The machine's side says `ready` once it has the port.
 *
 * @param {ChildProcess} child - The process
 * @param {StartedProgram} program - What was started, to tell a missing ssh
 * @returns {{ up: Promise<boolean>, closed: Promise<Omit<Outcome, 'ready'>> }}
 * Whether the machine's side runs, once known, and what ssh said by its end
 */
const follow = (child, program) => {
  /** @type {PromiseWithResolvers<boolean>} */
  const up = Promise.withResolvers();
  /** @type {PromiseWithResolvers<Omit<Outcome, 'ready'>>} */
  const closed = Promise.withResolvers();
  let stdout = '';
  let stderr = '';
  let missing = false;

  child.stdout?.on('data', chunk => {
    // The startup files of a shell may print something before.
    stdout = `${stdout}${chunk}`.slice(-OUTPUT_CHARS);

    if (/^ready$/m.test(stdout)) {
      up.resolve(true);
    }
  });
  child.stderr?.on('data', chunk => {
    stderr = `${stderr}${chunk}`.slice(-OUTPUT_CHARS);
  });
  child.stdin?.on('error', () => {
    // It ended, which `close` tells.
  });
  child.on('error', error => {
    missing = /** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT';
  });
  child.on('close', code => {
    missing ||= startError({ code }, stderr, program)?.code === 'ENOENT';
    up.resolve(false);
    closed.resolve({ stderr, missing });
  });

  return { up: up.promise, closed: closed.promise };
};

/**
 * Starts ssh to a machine and waits until it is in or gave up. It is the ssh of
 * file projects: no config or key of anybody's, and only the pinned host key.
 * It reads neither key again after that, so they are on disk only until then.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {Forward} forward - The connection
 * @param {Pick<ConnectOptions, 'socket' | 'signal'>} options - The socket and
 * the end
 * @returns {Promise<{ child: ChildProcessWithoutNullStreams, ready: boolean, closed: ReturnType<typeof follow>['closed'] }>}
 * The process, whether it is in, and what ssh said by its end
 */
const signIn = async (ctx, forward, { socket, signal }) => {
  const { id, name, tokenId, target } = forward;
  const { host, port, user, hostKey } = target;
  const [type = '', key = ''] = hostKey.split(' ');
  const server = { id, name, user, port, hostKey: { type, key } };
  const privateKey = await ctx.services.forwards.privateKey(tokenId);
  const files = await writeRunFiles(ctx.paths.home, server, { privateKey });

  try {
    // Of an option given twice, ssh takes the first.
    const args = ['-T', ...OPTIONS, ...sshOptions(server, files)];

    if (socket) {
      args.push('-R', `127.0.0.1:${FORWARD_PORT}:${socket}`);
    }

    const env = sshEnv(createSourceTools(), files);
    const child = spawn(...ownCommand('ssh', [...args, '--', host]), {
      env,
      signal,
    });
    const { up, closed } = follow(child, { command: 'ssh', env });
    const timer = setTimeout(() => child.kill(), READY_MS);
    const ready = await up;

    clearTimeout(timer);

    return { child, ready, closed };
  } finally {
    await files.dispose();
  }
};

/**
 * Runs ssh to a machine until the connection ends or its line is dead.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {Forward} forward - The connection
 * @param {ConnectOptions} options - The socket, the end and what to do when up
 * @returns {Promise<Outcome>} How it ended
 */
const connect = async (ctx, forward, options) => {
  const { child, ready, closed } = await signIn(ctx, forward, options);

  if (ready && options.socket) {
    await options.onReady();
  } else {
    child.stdin.end();
  }

  const end = await closed;

  return { ready, ...end };
};

/**
 * Connects to a machine once, until that connection ends. The port there may
 * still belong to the one before, when its line broke and sshd does not know
 * it yet. Without asking for the port ssh gets in, and the machine's side ends
 * the old one.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {Forward} forward - The connection
 * @param {Required<ConnectOptions>} options - As for one ssh
 * @returns {Promise<Outcome>} How it ended
 */
export const holdOnce = async (ctx, forward, options) => {
  let outcome = await connect(ctx, forward, options);

  if (!outcome.ready && PORT_REFUSED.test(outcome.stderr)) {
    await connect(ctx, forward, { ...options, socket: undefined });
    outcome = await connect(ctx, forward, options);
  }

  return outcome;
};
