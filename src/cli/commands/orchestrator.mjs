import { spawn } from 'node:child_process';
import { once } from 'node:events';

import { PROVIDER_IDS } from '#config/constants.mjs';
import { conflict, hasErrorCode, invalid } from '#core/errors.mjs';
import { TMUX_SESSION, TMUX_SOCKET } from '#orchestrator/constants.mjs';

import { choice, intArg } from '../arguments.mjs';
import { DEFAULT_PANE_LINES, MAX_PANE_LINES } from '../constants.mjs';
import { bind, clientOptions } from '../context.mjs';
import { escapeLines, formatProvider, formatTime } from '../format.mjs';
import { readValueArg } from '../input.mjs';
import { isInteractive } from '../io.mjs';
import { CliExit } from '../prompts.mjs';
import { patchSection } from '../settings.mjs';
import { parseProviderSpec } from '../values.mjs';
import { registerOrchestratorSettings } from './orchestrator-settings.mjs';

/** @import { Command } from 'commander' */
/** @import { Client, CommandContext, Io, Output } from '../types.d.ts' */

const LIFECYCLE = /** @type {const} */ ([
  ['start', 'start the orchestrator (when enabled)'],
  ['stop', 'stop the orchestrator'],
  ['restart', 'restart it, continuing the last session'],
]);

/**
 * Prints the orchestrator's status, its timestamps relative to now.
 *
 * @param {Output} out - The output
 * @param {any} status - `GET /orchestrator/status`
 * @returns {void}
 */
export const printOrchestratorStatus = (out, status) => {
  if (status.stuck) {
    out.line(`stuck: ${status.stuck}`);
  }
  out.pairs(
    Object.entries(status)
      .filter(
        ([key]) => key !== 'attach' && key !== 'stuck' && key !== 'doctor'
      )
      .map(([key, value]) => [
        key,
        key === 'since' || key.endsWith('At') ? formatTime(value) : value,
      ])
  );
};

/** Where the default orchestrator's routes are. */
const MAIN_BASE = '/orchestrator';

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
 * The tmux socket and session an orchestrator runs in.
 *
 * @param {Client} client - The local daemon
 * @param {string} base - The orchestrator's route prefix
 * @returns {Promise<{ socket: string, session: string }>} Where to attach
 */
const tmuxTarget = async (client, base) => {
  try {
    const status = await client.get(`${base}/status`);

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
const runTmux = async (args, env) => {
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
 * @param {Io} io - Streams
 * @param {Command} orchestrator - Parent command
 */
const registerDoctor = (io, orchestrator) => {
  const doctor = orchestrator
    .command('doctor')
    .description('inspect the tmux session and preview recovery')
    .option('--fix', 'apply one remedy')
    .option('--retry', 'resume paused recovery and apply one remedy')
    .option('--id <id>', 'inspect a named orchestrator');
  bind(io, clientOptions(doctor), async ctx => {
    const client = await ctx.client();
    const path = ctx.opts.id
      ? `/orchestrators/${encodeURIComponent(ctx.opts.id)}/doctor`
      : '/orchestrator/doctor';
    const fix = ctx.opts.fix || ctx.opts.retry;
    const body = await (fix
      ? client.post(path, { retry: Boolean(ctx.opts.retry) })
      : client.get(path));
    ctx.out.result(body, data => {
      ctx.out.line(
        `Doctor: ${data.state}${data.stuck ? ` (stuck: ${data.stuck})` : ''}`
      );
      ctx.out.line(
        `${fix ? 'Action' : 'Would do'}: ${data.action ?? 'wait'}${data.paused ? ' (paused, use --retry)' : ''}`
      );
      if (data.lastAction) {
        ctx.out.line(
          `Last action: ${data.lastAction.action} (${data.lastAction.outcome})`
        );
      }
      ctx.out.line('History');
      for (const check of data.history) {
        ctx.out.line(
          `${new Date(check.at).toISOString()}  ${check.state}${check.stuck ? ` · ${check.stuck}` : ''}`
        );
      }
    });
  });
};

/**
 * Registers `orchestrator status` and the start, stop and restart commands.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} orchestrator - The `orchestrator` command
 * @returns {void}
 */
const registerLifecycle = (io, orchestrator) => {
  const status = orchestrator
    .command('status')
    .description('state, provider and session');

  bind(io, clientOptions(status), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/orchestrator/status');

    ctx.out.result(body, data => printOrchestratorStatus(ctx.out, data));
  });

  for (const [name, description] of LIFECYCLE) {
    const command = orchestrator.command(name).description(description);

    bind(io, clientOptions(command), async ctx => {
      const client = await ctx.client();
      const body = await client.post(`/orchestrator/${name}`);

      ctx.out.result(body, data => {
        ctx.out.success(`orchestrator ${name} requested`);
        printOrchestratorStatus(ctx.out, data);
      });
    });
  }
};

/**
 * Registers `orchestrator nudge`, `pane` and `attach`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} orchestrator - The `orchestrator` command
 * @returns {void}
 */
const registerSession = (io, orchestrator) => {
  const nudge = orchestrator
    .command('nudge')
    .argument(
      '[text]',
      'what to type (default: the standard check-your-inbox nudge); - stdin, @file'
    )
    .description('wake an idle orchestrator');

  bind(io, clientOptions(nudge), async (ctx, textArg) => {
    let text;

    if (textArg !== undefined) {
      text = await readValueArg(ctx.io, textArg);
    }

    const client = await ctx.client();
    const result = await client.post(
      '/orchestrator/nudge',
      text ? { text } : {}
    );

    ctx.out.result(result, () => ctx.out.success('nudged'));
  });

  const pane = orchestrator
    .command('pane')
    .option(
      '-n, --lines <n>',
      'lines of scrollback (default 80)',
      intArg({ min: 1, max: MAX_PANE_LINES })
    )
    .description("read-only snapshot of the orchestrator's terminal");

  bind(io, clientOptions(pane), ctx => showPane(ctx));

  const attachCommand = orchestrator
    .command('attach')
    .option('-r, --read-only', 'attach without being able to type')
    .option(
      '--socket <path>',
      'unix socket of the local daemon (env VESPIARY_SOCKET)'
    )
    .option(
      '--home <dir>',
      'data directory used to find the socket (env VESPIARY_HOME)'
    )
    .description(
      "attach to the orchestrator's tmux session on this machine (detach: Ctrl-b d)"
    );

  bind(io, attachCommand, ctx => attach(ctx));
};

/**
 * Switches the orchestrator's provider, model, mode or account.
 *
 * @param {CommandContext} ctx - The command context
 * @param {{ provider: string, model: string | null }} spec - The provider and
 * model
 * @returns {Promise<void>}
 */
const useProvider = async (ctx, spec) => {
  const { mode, account } = ctx.opts;
  const client = await ctx.client();
  const entry = await patchSection(client, 'orchestrator', {
    provider: spec.provider,
    model: spec.model,
    effort: ctx.opts.effort ?? null,
    ...(mode ? { mode } : {}),
    ...(account ? { account: account === 'auto' ? null : account } : {}),
  });

  ctx.out.result(entry, data => {
    const next = data.value.enabled
      ? 'run `vespiary orchestrator restart` to apply'
      : 'it is disabled: `vespiary orchestrator enable` starts it with this';

    ctx.out.success(
      `orchestrator: ${formatProvider(data.value)} (${data.value.mode}); ${next}`
    );
  });
};

/**
 * Registers `orchestrator use`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} orchestrator - The `orchestrator` command
 * @returns {void}
 */
const registerUse = (io, orchestrator) => {
  const use = orchestrator
    .command('use')
    .argument(
      '<provider[:model]>',
      `${PROVIDER_IDS.join('|')}, optionally :model`,
      parseProviderSpec
    )
    .option('--effort <level>', 'reasoning effort')
    .option(
      '--mode <mode>',
      'tmux (interactive, long-lived) or headless (one turn per wake)',
      choice(['tmux', 'headless'], 'mode')
    )
    .option('--account <id>', 'pin an account ("auto" = pick by weight)')
    .description(
      "switch the orchestrator's provider/model (takes effect on the next restart)"
    );

  bind(io, clientOptions(use), useProvider);
};

/**
 * Registers `vespiary orchestrator` and its subcommands.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerOrchestratorCommands = (io, program) => {
  const orchestrator = program
    .command('orchestrator')
    .description('the orchestrator agent');

  registerDoctor(io, orchestrator);
  registerLifecycle(io, orchestrator);
  registerSession(io, orchestrator);
  registerUse(io, orchestrator);
  registerOrchestratorSettings(io, orchestrator);
};
