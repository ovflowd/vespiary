import { PROVIDER_IDS } from '#config/constants.mjs';

import { choice } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { formatProvider, formatTime } from '../format.mjs';
import { patchSection } from '../settings.mjs';
import {
  describeFallbacks,
  fallbackPatch,
  parseFallbacks,
  parseProviderSpec,
} from '../values.mjs';
import { registerSession } from './orchestrator-session.mjs';
import { registerOrchestratorSettings } from './orchestrator-settings.mjs';
export {
  MAIN_BASE,
  showPane,
  tmuxTarget,
  runTmux,
  attachArgs,
  attach,
  registerSession,
} from './orchestrator-session.mjs';
/** @import { Command } from 'commander' */

/** @import { CommandContext, Io, Output } from '../types.d.ts' */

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
export const printOrchestratorStatus = (out, { failover, ...status }) => {
  const shown = {
    ...status,
    ...(failover && {
      failover: `in place of ${failover.from} since ${formatTime(failover.since)}: ${failover.reason}`,
    }),
  };
  out.pairs(
    Object.entries(shown)
      .filter(([key]) => key !== 'attach')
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
const tmuxTarget = async (client, base) => {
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

  const doctor = orchestrator
    .command('doctor')
    .description('show automatic recovery and the last status update');
  bind(io, clientOptions(doctor), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/orchestrator/doctor');
    ctx.out.result(body, data =>
      printOrchestratorStatus(ctx.out, { state: data.state, ...data.doctor })
    );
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
    ...(ctx.opts.accountFailover && { accountFailover: true }),
    ...(account ? { account: account === 'auto' ? null : account } : {}),
    ...fallbackPatch(ctx.opts),
  });

  ctx.out.result(entry, data => {
    const next = data.value.enabled
      ? 'run `vespiary orchestrator restart` to apply'
      : 'it is disabled: `vespiary orchestrator enable` starts it with this';

    const target = `${formatProvider(data.value)} (${data.value.mode})`;
    const saved = [target, describeFallbacks(ctx.opts)].filter(Boolean);
    ctx.out.success(`orchestrator: ${saved.join(', ')}; ${next}`);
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
    .option('--account-failover', 'allow another account of this provider')
    .option('--account <id>', 'pin an account ("auto" = pick by weight)')
    .option(
      '--fallbacks <providers>',
      'where it runs during an outage, in order: grok,codex, "none" or "auto"',
      parseFallbacks
    )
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

  registerLifecycle(io, orchestrator);
  registerSession(io, orchestrator);
  registerUse(io, orchestrator);
  registerOrchestratorSettings(io, orchestrator);
};
