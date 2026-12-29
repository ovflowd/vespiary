import { spawn } from 'node:child_process';
import { once } from 'node:events';

import { conflict, hasErrorCode, invalid } from '#core/errors.mjs';
import { TMUX_SESSION, TMUX_SOCKET } from '#orchestrator/constants.mjs';

import { intArg } from '../arguments.mjs';
import { DEFAULT_PANE_LINES, MAX_PANE_LINES } from '../constants.mjs';
import { bind, clientOptions, localTargetOptions } from '../context.mjs';
import { escapeLines } from '../format.mjs';
import { readValueArg } from '../input.mjs';
import { onInterrupt } from '../interrupt.mjs';
import { isInteractive } from '../io.mjs';
import { CliExit } from '../prompts.mjs';
/** @import { Command } from 'commander' */
/** @import { Client, CommandContext, Io } from '../types.d.ts' */

/** Where the default orchestrator's routes are. */
export const MAIN_BASE = '/orchestrator';

const NUDGE_WAIT_MS = 120_000;

/**
 * Prints an orchestrator's terminal, failing when there is no session.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} [base] - The orchestrator's route prefix
 * @returns {Promise<void>}
 */
export const showPane = async (ctx, base = MAIN_BASE) => {
  const client = await ctx.client();
  const body = await client.get(`${base}/pane`, {
    lines: ctx.opts.lines ?? DEFAULT_PANE_LINES,
  });

  if (!body.text) {
    const status = await client.get(`${base}/status`);

    if (!status.session) {
      throw conflict(
        `no orchestrator session (state ${status.state}${status.enabled ? '' : ', disabled'})`
      );
    }
  }

  ctx.out.result(body, data =>
    ctx.io.stdout.write(
      escapeLines(String(data.text ?? '')).replace(/\n?$/, '\n')
    )
  );
};

/**
 * Why there is nothing to attach to in headless mode, and what to use instead.
 *
 * @param {string} base - The orchestrator's route prefix
 * @returns {string} The reason
 */
const noTerminal = base => {
  const [, group, id] = base.split('/');
  const [pane, nudge] = ['pane', 'nudge'].map(command =>
    ['vespiary', group, command, id].filter(Boolean).join(' ')
  );

  return `this orchestrator runs headless, so it has no terminal: watch it with \`${pane}\` and write to it with \`${nudge}\``;
};

/**
 * The tmux socket and session an orchestrator runs in.
 *
 * @param {Client} client - The local daemon
 * @param {string} base - The orchestrator's route prefix
 * @returns {Promise<{ socket: string, session: string }>} Where to attach
 */
export const tmuxTarget = async (client, base) => {
  try {
    const status = await client.get(`${base}/status`);
    if (status.mode === 'headless') {
      throw conflict(noTerminal(base));
    }

    return {
      socket: status.attach?.socket ?? TMUX_SOCKET,
      session: status.attach?.session ?? TMUX_SESSION,
    };
  } catch (error) {
    // A daemon from before the orchestrator module had routes.
    if (base === MAIN_BASE && hasErrorCode(error, 'E_NOT_FOUND')) {
      return { socket: TMUX_SOCKET, session: TMUX_SESSION };
    }

    throw error;
  }
};

/**
 * Runs tmux attached to this terminal.
 *
 * @param {string[]} args - tmux's arguments
 * @param {NodeJS.ProcessEnv} env - The environment
 * @returns {Promise<number>} tmux's exit code
 */
export const runTmux = async (args, env) => {
  const child = spawn('tmux', args, { stdio: 'inherit', env });

  try {
    const [code] = await once(child, 'exit');

    return code ?? 1;
  } catch (error) {
    throw invalid(
      `cannot run tmux: ${/** @type {Error} */ (error).message}`,
      undefined,
      error
    );
  }
};

/**
 * The tmux arguments that attach to one session. The `=` makes the target an
 * exact name: tmux otherwise takes a prefix, and `vespiary-orchestrator` is a
 * prefix of every other orchestrator's session, so attaching to one that is
 * not running would land (and type) in another.
 *
 * @param {{ socket: string, session: string, readOnly: boolean }} target
 * - The tmux socket, the session, and whether to attach without typing
 * @returns {string[]} The arguments
 */
export const attachArgs = ({ socket, session, readOnly }) => [
  '-L',
  socket,
  'attach-session',
  ...(readOnly ? ['-r'] : []),
  '-t',
  `=${session}`,
];

/**
 * Attaches this terminal to an orchestrator's tmux session.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} [base] - The orchestrator's route prefix
 * @returns {Promise<void>}
 */
export const attach = async (ctx, base = MAIN_BASE) => {
  if (!isInteractive(ctx.io)) {
    throw invalid('orchestrator attach needs a terminal');
  }

  const client = await ctx.client();

  if (client.target.kind !== 'socket') {
    throw invalid(
      'attach only works on the node running the orchestrator; ssh there and run it without VESPIARY_URL'
    );
  }

  const { socket, session } = await tmuxTarget(client, base);
  const code = await runTmux(
    attachArgs({ socket, session, readOnly: Boolean(ctx.opts.readOnly) }),
    ctx.io.env
  );

  if (code !== 0) {
    throw new CliExit(
      Number(code),
      `tmux exited with ${code} (is the orchestrator running here in tmux mode?)`
    );
  }
};

/**
 * Sends an optional message to an orchestrator, reading stdin or a file
 * before connecting to the daemon.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string | undefined} textArg - The optional input
 * @param {() => string} base - Resolves the orchestrator route
 * @param {string} confirmation - The success text
 */
export const nudgeSession = async (ctx, textArg, base, confirmation) => {
  let text;

  if (textArg !== undefined) {
    text = await readValueArg(ctx.io, textArg);
  }

  const client = await ctx.client();
  const result = await client.post(`${base()}/nudge`, text ? { text } : {});
  if (result.queued && Number.isSafeInteger(result.receipt)) {
    using interrupt = onInterrupt();
    const signal = AbortSignal.any([
      interrupt.signal,
      AbortSignal.timeout(NUDGE_WAIT_MS),
    ]);
    if (!ctx.out.json) {
      ctx.out.info(
        'Nudge queued. Waiting for delivery (Ctrl-C stops waiting).'
      );
    }
    const stream = client.stream('/events', {
      query: {
        since: result.receipt,
        types: ['orchestrator.nudged', 'alert'],
      },
      signal,
    });
    try {
      for await (const event of stream) {
        const { type, data } = JSON.parse(event.data);
        if (type === 'orchestrator.nudged' && data.receipt === result.receipt) {
          ctx.out.result({ ok: true }, () => ctx.out.success(confirmation));
          return;
        }
        if (type === 'alert' && data.details?.receipt === result.receipt) {
          throw conflict(data.text);
        }
      }
    } catch (error) {
      // The client can throw on abort before the stream's headers arrive.
      if (!signal.aborted) {
        throw error;
      }
    }
    if (!signal.aborted) {
      throw conflict(
        'Lost the nudge receipt. Check the pane or alerts before retrying.'
      );
    }
    ctx.out.result(result, () =>
      ctx.out.success('Nudge still queued. Delivery has not been confirmed.')
    );
    return;
  }

  ctx.out.result(result, ({ queued }) =>
    ctx.out.success(
      queued ? 'queued: typed once the orchestrator is free' : confirmation
    )
  );
};

/**
 * Registers `orchestrator nudge`, `pane` and `attach`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} orchestrator - The `orchestrator` command
 * @returns {void}
 */
export const registerSession = (io, orchestrator) => {
  const nudge = orchestrator
    .command('nudge')
    .argument(
      '[text]',
      'what to type (default: the standard check-your-inbox nudge); - stdin, @file'
    )
    .description('wake an idle orchestrator');

  bind(io, clientOptions(nudge), (ctx, textArg) =>
    nudgeSession(ctx, textArg, () => '/orchestrator', 'nudged')
  );

  const pane = orchestrator
    .command('pane')
    .option(
      '-n, --lines <n>',
      `lines of scrollback (default ${DEFAULT_PANE_LINES})`,
      intArg({ min: 1, max: MAX_PANE_LINES })
    )
    .description("read-only snapshot of the orchestrator's terminal");

  bind(io, clientOptions(pane), ctx => showPane(ctx));

  const attachCommand = orchestrator
    .command('attach')
    .option('-r, --read-only', 'attach without being able to type');
  localTargetOptions(attachCommand);
  attachCommand.description(
    "attach to the orchestrator's tmux session on this machine (detach: Ctrl-b d)"
  );

  bind(io, attachCommand, ctx => attach(ctx));
};
