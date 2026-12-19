import { once } from 'node:events';

import { invalid } from '#core/errors.mjs';
import { SIGNER_DEFAULTS } from '#security/constants.mjs';

import { bind, clientOptions, optionPath } from '../context.mjs';
import { escapeLines } from '../format.mjs';
import { stableNodePath } from '../system.mjs';

/** @import { Command } from 'commander' */
/** @import { CommandContext, Io } from '../types.d.ts' */

const SOCKET_MODE = /^[0-7]{3}$/;

/**
 * Parses `--socket-mode` (a commander argParser).
 *
 * @param {string} value - An octal mode such as 660
 * @returns {number} The mode
 */
const socketModeArg = value => {
  if (!SOCKET_MODE.test(value)) {
    throw invalid('--socket-mode takes an octal mode such as 660');
  }

  return Number.parseInt(value, 8);
};

/**
 * Creates the signing key, explaining a permission error.
 *
 * @param {(options: { keyDir: string }) => Promise<any>} ensureSigningKey - The
 * signer's key setup
 * @param {string} keyDir - Where the key goes
 * @returns {Promise<any>} The key file, whether it was created, and its public
 * key
 */
const createKey = async (ensureSigningKey, keyDir) => {
  try {
    const key = await ensureSigningKey({ keyDir });

    return key;
  } catch (error) {
    const { code } = /** @type {NodeJS.ErrnoException} */ (error);

    if (code === 'EACCES' || code === 'EPERM') {
      throw invalid(
        `cannot write ${keyDir}: run this as root (sudo vespiary signer setup ...) or pick --key-dir`,
        undefined,
        error
      );
    }

    throw error;
  }
};

/**
 * Prints the key and the settings that turn signing on.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} result - The setup result
 * @param {string} defaultSocket - The signer's default socket
 * @returns {void}
 */
const printSetup = ({ out, io }, result, defaultSocket) => {
  out.success(`${result.created ? 'created' : 'found'} ${result.keyFile}`);
  out.line(result.publicKey);

  if (result.allowedSigners) {
    out.line(`allowed_signers: ${result.allowedSigners.trim()}`);
  }

  out.line();
  out.line("Then, as the daemon's user:");
  out.line(
    `  vespiary config set executor.signing.publicKey '${result.publicKey}'`
  );

  if (result.socket !== defaultSocket) {
    out.line(`  vespiary config set executor.signing.socket ${result.socket}`);
  }

  out.line('  vespiary config set executor.signing.enabled on');

  if (result.unit) {
    out.line();
    io.stdout.write(escapeLines(result.unit));
  }
};

/**
 * Creates the signing key and prints how to use it.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<void>}
 */
const setupSigner = async ctx => {
  const setup = await import('#security/signer-setup.mjs');
  const keyDir = optionPath(ctx, 'keyDir') ?? SIGNER_DEFAULTS.keyDir;
  const socket = ctx.opts.socket ?? SIGNER_DEFAULTS.socket;

  if (ctx.opts.printUnit && !ctx.opts.group) {
    throw invalid("--print-unit needs --group <the daemon's group>");
  }

  const key = await createKey(setup.ensureSigningKey, keyDir);
  const nodePath = await stableNodePath(ctx.io.env);
  const result = {
    keyFile: key.keyFile,
    created: key.created,
    publicKey: key.publicKey,
    allowedSigners: ctx.opts.email
      ? setup.allowedSignersLine(ctx.opts.email, key.publicKey)
      : null,
    socket,
    unit: ctx.opts.printUnit
      ? setup.renderSignerUnit({
          group: ctx.opts.group,
          keyDir,
          socket,
          nodePath,
        })
      : null,
  };

  ctx.out.result(result, data => printSetup(ctx, data, SIGNER_DEFAULTS.socket));
};

/**
 * Serves signing requests until SIGTERM or SIGINT.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<void>}
 */
const serveSigner = async ctx => {
  const signer = await import('#security/signer.mjs');
  await using handle = await signer.serveSigner({
    socket: ctx.opts.socket,
    keyFile: ctx.opts.key,
    socketMode: ctx.opts.socketMode,
    env: ctx.io.env,
    stderr: ctx.io.stderr,
  });
  const stopped = new AbortController();

  try {
    await Promise.race([
      once(process, 'SIGTERM', { signal: stopped.signal }),
      once(process, 'SIGINT', { signal: stopped.signal }),
    ]);
  } finally {
    stopped.abort();
  }
};

/**
 * Registers `vespiary signer status`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} signer - The `signer` command
 * @returns {void}
 */
const registerStatus = (io, signer) => {
  const status = signer
    .command('status')
    .description('whether the daemon reaches the signer');

  bind(io, clientOptions(status), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/security/signer');

    ctx.out.result(body, data =>
      ctx.out.pairs([
        [
          'signing',
          data.enabled ? 'enabled' : 'disabled (executor.signing.enabled)',
        ],
        ['socket', data.socket],
        ['reachable', data.reachable ? 'yes' : 'no'],
        ['detail', data.detail],
      ])
    );
  });
};

/**
 * Registers `vespiary signer`: commit-signing custody. `serve` and the `sign`
 * shim are internal; `status` and `setup` are for the admin.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerSignerCommands = (io, program) => {
  const signer = program
    .command('signer')
    .description('optional commit signer that keeps the key from the agents');

  registerStatus(io, signer);

  const setup = signer
    .command('setup')
    .option(
      '--key-dir <dir>',
      "where the signer keeps its key (owned by the signer's user)"
    )
    .option('--email <email>', 'committer email, for an allowed_signers line')
    .option('--group <group>', "the daemon's group, for --print-unit")
    .option('--socket <path>', "the signer's socket")
    .option('--print-unit', 'also print the systemd unit for the signer')
    .option('--json', 'print JSON')
    .description(
      'create the signing key (run as root) and print the settings and unit to use it'
    );

  bind(io, setup, setupSigner);

  const serve = signer
    .command('serve', { hidden: true })
    .option('--socket <path>', 'unix socket to listen on')
    .option(
      '--key <file>',
      "SSH signing key (readable only by the signer's user)"
    )
    .option(
      '--socket-mode <octal>',
      "socket permissions (default 660: the daemon's group may connect)",
      socketModeArg
    )
    .description('serve signing requests until SIGTERM');

  bind(io, serve, serveSigner);
};
