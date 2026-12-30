import { PROVIDER_IDS } from '#config/constants.mjs';
import { invalid } from '#core/errors.mjs';

import { choice, enc, examples, intArg } from '../arguments.mjs';
import { DEFAULT_PANE_LINES, MAX_PANE_LINES } from '../constants.mjs';
import { bind, clientOptions, localTargetOptions } from '../context.mjs';
import { formatProvider } from '../format.mjs';
import {
  describeFallbacks,
  fallbackPatch,
  parseBoolean,
  parseFallbacks,
  parseProviderSpec,
} from '../values.mjs';
import {
  sessionMessages,
  nudgeSession,
  attach,
  showPane,
} from './orchestrator-session.mjs';
import { printOrchestratorStatus } from './orchestrator.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io } from '../types.d.ts' */

const ID = 'orchestrator id (main is the default one)';

const LIFECYCLE = /** @type {const} */ ([
  ['start', 'start it (when enabled)'],
  ['stop', 'stop it'],
  ['restart', 'restart it, continuing its last session'],
]);

/**
 * A row's provider and model, and the provider it stands in for.
 *
 * @param {any} row - An orchestrator's status
 * @returns {string} The provider, with `:model` when set
 */
const providerCell = row =>
  formatProvider(row) + (row.failover ? ` (for ${row.failover.from})` : '');

/**
 * Whether a row is paused on a usage limit.
 *
 * @param {any} row - An orchestrator's status
 * @returns {string} `paused` or `-`
 */
const limitCell = row => (row.usageLimited ? 'paused' : '-');

/**
 * A row's tokens today.
 *
 * @param {any} row - An orchestrator's status
 * @returns {string} Input and output tokens together
 */
const tokensCell = row =>
  row.usageToday
    ? String(row.usageToday.inputTokens + row.usageToday.outputTokens)
    : '-';

/** @type {Column[]} */
const COLUMNS = [
  { key: 'id' },
  { key: 'state' },
  { key: 'enabled', format: 'yesNo' },
  { key: 'provider', get: providerCell },
  { key: 'mode' },
  { key: 'claims', align: 'right' },
  { key: 'limited', label: 'usage limit', get: limitCell },
  { key: 'tokens', label: 'tokens today', align: 'right', get: tokensCell },
  { key: 'error', max: 70, format: 'said' },
];

/**
 * The route prefix of one orchestrator.
 *
 * @param {string} id - The orchestrator
 * @returns {string} The prefix
 */
const baseOf = id => `/orchestrators/${enc(id)}`;

/**
 * The fields `add` and `set` send, from the provider spec and the options.
 *
 * @param {CommandContext} ctx - The command context
 * @param {{ provider: string, model: string | null } | undefined} spec - The
 * provider and model, if given
 * @returns {Record<string, unknown>} The fields
 */
const specFields = (ctx, spec) => {
  const { mode, account, enabled } = ctx.opts;

  return {
    ...(spec ? { provider: spec.provider, model: spec.model } : {}),
    ...(spec || ctx.opts.effort ? { effort: ctx.opts.effort ?? null } : {}),
    ...(mode ? { mode } : {}),
    ...(ctx.opts.accountFailover && { accountFailover: true }),
    ...(account ? { account: account === 'auto' ? null : account } : {}),
    ...(enabled === undefined ? {} : { enabled }),
    ...fallbackPatch(ctx.opts),
  };
};

/**
 * Adds the provider, mode, account and switch options.
 *
 * @param {Command} command - The command
 * @returns {Command} The command
 */
const withSpecOptions = command =>
  command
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
    .option('--enabled <on|off>', 'run it or keep it stopped', parseBoolean);

/**
 * Registers `orchestrators ls` and `add`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} orchestrators - The `orchestrators` command
 * @returns {void}
 */
const registerList = (io, orchestrators) => {
  const ls = orchestrators
    .command('ls')
    .alias('list')
    .description('every orchestrator with its state, claims and usage');

  bind(io, clientOptions(ls), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/orchestrators');

    ctx.out.result(body, data => {
      ctx.out.table(data.orchestrators, COLUMNS, { empty: 'none' });
      ctx.out.line(`routing: ${data.routing}`);
    });
  });

  const add = withSpecOptions(
    orchestrators
      .command('add')
      .argument('<id>', 'a short lowercase name, such as work or night')
      .argument(
        '<provider[:model]>',
        `${PROVIDER_IDS.join('|')}, optionally :model`,
        parseProviderSpec
      )
      .description('add an orchestrator with its own provider and account')
  );

  examples(add, [
    'vespiary orchestrators add second claude --account acc_123 --fallbacks grok',
    'vespiary orchestrators add night codex:gpt-5 --mode headless',
  ]);
  bind(io, clientOptions(add), async (ctx, id, spec) => {
    const client = await ctx.client();
    const status = await client.post('/orchestrators', {
      id,
      ...specFields(ctx, spec),
    });

    ctx.out.result(status, data =>
      ctx.out.success(`added orchestrator ${data.id} (${formatProvider(data)})`)
    );
  });
};

/**
 * What `set` saved, and whether it waits for a restart. During an outage
 * another provider runs than the saved one.
 *
 * @param {CommandContext} ctx - The command context
 * @param {Record<string, unknown>} fields - What it sent
 * @param {any} status - The orchestrator's status after it
 * @returns {string} The change
 */
const describeChange = (ctx, fields, status) => {
  const moves = describeFallbacks(ctx.opts);
  if (Object.keys(fields).every(key => key === 'fallbacks')) {
    return moves;
  }
  const target = formatProvider(status.configured ?? status);

  return `${[target, moves].filter(Boolean).join(', ')}; restart it to apply`;
};

/**
 * Registers `orchestrators set` and `rm`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} orchestrators - The `orchestrators` command
 * @returns {void}
 */
const registerChanges = (io, orchestrators) => {
  const set = withSpecOptions(
    orchestrators
      .command('set')
      .argument('<id>', ID)
      .argument(
        '[provider[:model]]',
        `${PROVIDER_IDS.join('|')}, optionally :model`,
        parseProviderSpec
      )
      .description(
        "change an orchestrator's provider, model, mode, account or switch"
      )
  );

  bind(io, clientOptions(set), async (ctx, id, spec) => {
    const fields = specFields(ctx, spec);
    if (Object.keys(fields).length === 0) {
      throw invalid('nothing to change');
    }

    const client = await ctx.client();
    const status = await client.patch(baseOf(id), fields);

    ctx.out.result(status, data =>
      ctx.out.success(
        `orchestrator ${data.id}: ${describeChange(ctx, fields, data)}`
      )
    );
  });

  const rm = orchestrators
    .command('rm')
    .alias('remove')
    .argument('<id>', ID)
    .description('remove an orchestrator and end its session');

  bind(io, clientOptions(rm, { yes: true }), async (ctx, id) => {
    await ctx.confirm(`Remove orchestrator ${id} and end its session?`);
    const client = await ctx.client();
    await client.delete(baseOf(id));
    ctx.out.result({ id, removed: true }, () =>
      ctx.out.success(`removed orchestrator ${id}`)
    );
  });
};

/**
 * Registers `orchestrators status`, `start`, `stop` and `restart`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} orchestrators - The `orchestrators` command
 * @returns {void}
 */
const registerControls = (io, orchestrators) => {
  const status = orchestrators
    .command('status')
    .argument('<id>', ID)
    .description("an orchestrator's state, provider and session");

  bind(io, clientOptions(status), async (ctx, id) => {
    const client = await ctx.client();
    const body = await client.get(`${baseOf(id)}/status`);

    ctx.out.result(body, data => printOrchestratorStatus(ctx.out, data));
  });

  for (const [name, description] of LIFECYCLE) {
    const command = orchestrators
      .command(name)
      .argument('<id>', ID)
      .description(description);

    bind(io, clientOptions(command), async (ctx, id) => {
      const client = await ctx.client();
      const body = await client.post(`${baseOf(id)}/${name}`);

      ctx.out.result(body, data => {
        ctx.out.success(`orchestrator ${id} ${name} requested`);
        printOrchestratorStatus(ctx.out, data);
      });
    });
  }
};

/**
 * Registers `orchestrators nudge`, `pane` and `attach`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} orchestrators - The `orchestrators` command
 * @returns {void}
 */
const registerSession = (io, orchestrators) => {
  bind(
    io,
    clientOptions(
      orchestrators
        .command('messages')
        .argument('<id>', ID)
        .description('list queued and unconfirmed messages')
    ),
    (ctx, id) => sessionMessages(ctx, baseOf(id))
  );
  bind(
    io,
    clientOptions(
      orchestrators
        .command('drop')
        .argument('<id>', ID)
        .argument('<message-id>', 'queued message ID from the messages command')
        .description('drop one queued message')
    ),
    (ctx, id, key) => sessionMessages(ctx, baseOf(id), key)
  );
  const nudge = orchestrators
    .command('nudge')
    .argument('<id>', ID)
    .argument('[text]', 'what to type; - stdin, @file')
    .description('wake an idle orchestrator');

  bind(io, clientOptions(nudge), (ctx, id, textArg) =>
    nudgeSession(ctx, textArg, () => baseOf(id), `nudged ${id}`)
  );

  const pane = orchestrators
    .command('pane')
    .argument('<id>', ID)
    .option(
      '-n, --lines <n>',
      `lines of scrollback (default ${DEFAULT_PANE_LINES})`,
      intArg({ min: 1, max: MAX_PANE_LINES })
    )
    .description("read-only snapshot of an orchestrator's terminal");

  bind(io, clientOptions(pane), (ctx, id) => showPane(ctx, baseOf(id)));

  const attachCommand = orchestrators
    .command('attach')
    .argument('<id>', ID)
    .option('-r, --read-only', 'attach without being able to type');
  localTargetOptions(attachCommand);
  attachCommand.description(
    "attach to an orchestrator's tmux session on this machine (detach: Ctrl-b d)"
  );

  bind(io, attachCommand, (ctx, id) => attach(ctx, baseOf(id)));
};

/**
 * Registers `vespiary orchestrators` and its subcommands.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerOrchestratorsCommands = (io, program) => {
  const orchestrators = program
    .command('orchestrators')
    .description(
      'several orchestrators, each with its own provider and account'
    );

  registerList(io, orchestrators);
  registerChanges(io, orchestrators);
  registerControls(io, orchestrators);
  registerSession(io, orchestrators);
};
