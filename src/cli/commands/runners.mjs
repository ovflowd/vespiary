import { invalid } from '#core/errors.mjs';
import { RUNNER_KIND_IDS } from '#runners/kinds.mjs';

import { choice, enc, examples, intArg, keyValue } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { parseBoolean } from '../values.mjs';
import { registerCodexRunnerCommands } from './runners-codex.mjs';
import {
  githubFlags,
  printGithubPool,
  printWarnings,
} from './runners-github.mjs';
import { kindOptionValues, secretOption } from './runners-input.mjs';
import { confirmEnding, patchPool } from './runners-live.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io } from '../types.d.ts' */

const POOL = 'pool name or id, or <pool>/<slot> for one slot';

/** What each action says when it is done. */
const ACTIONS = /** @type {const} */ ([
  ['start', 'start a pool, or let a slot take sessions or jobs again'],
  [
    'drain',
    'take no new sessions or jobs; running ones finish (a Codex drain stops the server: asks first)',
  ],
  [
    'stop',
    'drain and end live sessions or jobs now (asks first when any is live)',
  ],
  [
    'restart',
    "restart a pool's orchestrator or clear a GitHub pool's faults; sessions and jobs keep running (Codex: the servers, asks first)",
  ],
]);

/**
 * A pool's or slot's observed state.
 *
 * @param {any} row - The pool or slot
 * @returns {string} The state
 */
const stateCell = row => row.status?.state ?? 'unknown';

/**
 * How many sessions a pool serves.
 *
 * @param {any} row - The pool
 * @returns {number} The count
 */
const busyCell = row => row.status?.busy ?? 0;

/**
 * The runner id a slot's `/healthz` reported.
 *
 * @param {any} row - The slot
 * @returns {string} The id, or empty
 */
const runnerCell = row => row.status?.runnerId ?? '';

/** @type {Column[]} */
const POOL_COLUMNS = [
  { key: 'name' },
  { key: 'kind' },
  { key: 'node', from: 'nodeId' },
  { key: 'desired' },
  { key: 'state', get: stateCell },
  { key: 'busy', get: busyCell, align: 'right' },
  { key: 'slots', from: 'instances', align: 'right' },
  { key: 'mcp', from: 'mcpEnabled', format: 'yesNo' },
  { key: 'secret', from: 'hasSecret', format: 'yesNo' },
];

/** @type {Column[]} */
const SLOT_COLUMNS = [
  { key: 'slot', from: 'n', align: 'right' },
  { key: 'desired' },
  { key: 'state', get: stateCell },
  { key: 'runner', get: runnerCell },
  { key: 'seen', from: 'observedAt', format: 'time' },
];

/**
 * Whether Vespiary saw a Codex instance's sign-in succeed.
 *
 * @param {any} row - The instance
 * @returns {string} yes, no, or the last error
 */
const signedInCell = row => {
  if (row.status?.signedIn) {
    return 'yes';
  }

  return row.status?.loginError ? 'failed' : 'no';
};

/** @type {Column[]} */
const CODEX_COLUMNS = [
  { key: 'instance', from: 'n', align: 'right' },
  { key: 'desired' },
  { key: 'state', get: stateCell },
  { key: 'signed in', get: signedInCell },
  { key: 'seen', from: 'observedAt', format: 'time' },
];

/**
 * Splits `<pool>/<slot>` into its parts.
 *
 * @param {string} target - The pool, or pool and slot
 * @returns {{ pool: string, slot: number | undefined }} The parts
 */
export const parseTarget = target => {
  const match = /^(.+)\/(\d+)$/.exec(target);

  if (!match) {
    return { pool: target, slot: undefined };
  }

  return { pool: String(match[1]), slot: Number(match[2]) };
};

/**
 * Prints a pool and its slots.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} pool - The pool
 * @returns {void}
 */
const printPool = (ctx, pool) => {
  if (pool.kind === 'github') {
    printGithubPool(ctx, pool);

    return;
  }

  ctx.out.pairs([
    ['name', pool.name],
    ['id', pool.id],
    ['kind', pool.kind],
    ['node', pool.nodeId],
    ['desired', pool.desired],
    ['state', pool.status?.state ?? 'unknown'],
    ['busy', pool.status?.busy ?? 0],
    ['label', pool.label ?? pool.name],
    ['mcp', pool.mcpEnabled ? 'yes' : 'no'],
    ['secret', pool.hasSecret ? `set (version ${pool.secretVersion})` : 'none'],
    ['options', JSON.stringify(pool.options)],
  ]);

  if (pool.status?.lastError) {
    ctx.out.warn(`last error (from the runner): ${pool.status.lastError}`);
  }

  if (pool.kind === 'codex') {
    ctx.out.warn(
      'experimental: each instance is one ChatGPT login and its paired devices, not a pool of runners'
    );
    ctx.out.table(pool.slots ?? [], CODEX_COLUMNS, { empty: 'no instances' });

    return;
  }

  ctx.out.table(pool.slots ?? [], SLOT_COLUMNS, { empty: 'no slots' });
};

/**
 * Registers `runners ls` and `show`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} runners - The `runners` command
 * @returns {void}
 */
const registerReads = (io, runners) => {
  const ls = runners
    .command('ls')
    .alias('list')
    .option('--node <id>', "only this node's pools")
    .description('list runner pools with their state');

  bind(io, clientOptions(ls), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/runners');
    const pools = ctx.opts.node
      ? body.pools.filter(
          (/** @type {any} */ pool) => pool.nodeId === ctx.opts.node
        )
      : body.pools;

    ctx.out.result({ pools, kinds: body.kinds }, data =>
      ctx.out.table(data.pools, POOL_COLUMNS, {
        empty:
          'no runner pools (vespiary runners add claude|github --node <id>)',
      })
    );
  });

  const show = runners
    .command('show')
    .argument('<pool>', 'pool name or id')
    .description('show a pool, its slots and what the runner last reported');

  bind(io, clientOptions(show), async (ctx, pool) => {
    const client = await ctx.client();
    const body = await client.get(`/runners/${enc(pool)}`);

    ctx.out.result(body, data => printPool(ctx, data));
  });
};

/**
 * Registers `runners doctor` and `logs`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} runners - The `runners` command
 * @returns {void}
 */
const registerDiagnostics = (io, runners) => {
  const doctor = runners
    .command('doctor')
    .description("check this node's runner install, units, secret and health");

  bind(io, clientOptions(doctor), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/runners/doctor');

    ctx.out.result(body, data => {
      for (const check of data.checks) {
        if (check.ok) {
          ctx.out.success(`${check.name}: ${check.detail}`);
        } else {
          ctx.out.error(`${check.name}: ${check.detail}`);
        }
      }

      ctx.out.line(
        "Claude's own check is an interactive session: run `claude self-hosted-runner doctor` as an admin."
      );
    });
  });

  const logs = runners
    .command('logs')
    .argument('<target>', POOL)
    .option('--lines <n>', 'how many lines', intArg({ min: 1, max: 100_000 }))
    .description("the end of the orchestrator's log, or of one slot's");

  bind(io, clientOptions(logs), async (ctx, target) => {
    const { pool, slot } = parseTarget(target);
    const client = await ctx.client();
    const body = await client.get(`/runners/${enc(pool)}/logs`, {
      slot,
      lines: ctx.opts.lines,
    });

    ctx.out.result(body, data => {
      for (const line of data.lines) {
        ctx.out.line(line);
      }
    });
  });
};

/**
 * Adds a pool from `runners add`.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} kind - The runner kind
 * @returns {Promise<void>}
 */
const addPool = async (ctx, kind) => {
  const instances = ctx.opts.instances ?? ctx.opts.count;

  if (instances === undefined) {
    throw invalid('pass --instances (or --count for GitHub)');
  }

  const secret = await secretOption(ctx);
  const client = await ctx.client();
  const pool = await client.post('/runners', {
    kind,
    node: ctx.opts.node,
    instances,
    name: ctx.opts.name,
    label: ctx.opts.label,
    mcp: kind === 'github' ? false : ctx.opts.mcp,
    secret,
    options: kindOptionValues(ctx) ?? {},
  });

  ctx.out.result(pool, data => {
    ctx.out.success(`added ${data.name} (${data.instances} slots, stopped)`);
    printWarnings(ctx, data);

    if (data.kind === 'codex') {
      ctx.out.line(
        `  next: vespiary runners login ${data.name}/1, vespiary runners start ${data.name}, vespiary runners pair ${data.name}/1`
      );

      return;
    }

    ctx.out.line(`  next: vespiary runners start ${data.name}`);
  });
};

/**
 * Registers `runners add`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} runners - The `runners` command
 * @returns {void}
 */
const registerChanges = (io, runners) => {
  const add = runners
    .command('add')
    .argument(
      '<kind>',
      RUNNER_KIND_IDS.join('|'),
      choice(RUNNER_KIND_IDS, 'kind')
    )
    .requiredOption(
      '--node <id>',
      'the node that runs it (see vespiary nodes ls)'
    )
    .option(
      '--instances <n>',
      'slots, at most what the install created',
      intArg({ min: 1, max: 64 })
    )
    .option(
      '--count <n>',
      'GitHub: warm runners (same as --instances)',
      intArg({ min: 1, max: 64 })
    )
    .option('--name <name>', 'pool name (default: <kind>-<node name>)')
    .option('--label <label>', 'how the runners appear on claude.ai')
    .option('--no-mcp', "don't give sessions Vespiary's MCP server")
    .option(
      '--secret <value>',
      'the environment secret: - (stdin or prompt), @file or env:NAME'
    )
    .option('--option <key=value>', 'a kind option (repeatable)', keyValue)
    .description('add a runner pool on a node (stopped until you start it)');

  githubFlags(add);
  examples(add, [
    'vespiary runners add claude --node n_abc --instances 4 --secret @/root/environment-secret',
    'vespiary runners add codex --node n_abc --instances 1   # experimental: runners.codex.enabled',
    'vespiary runners add github --node n_abc --scope org:acme --group ci --labels gpu --count 2 --app-id 123 --app-key @app.pem',
    'vespiary runners add github --node n_abc --scope repo:acme/api --count 1 --github-token env:GITHUB_RUNNER_TOKEN',
  ]);
  bind(io, clientOptions(add), addPool);
};

/**
 * Registers `runners set`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} runners - The `runners` command
 * @returns {void}
 */
const registerSet = (io, runners) => {
  const set = runners
    .command('set')
    .argument('<pool>', 'pool name or id')
    .option('--instances <n>', 'slots', intArg({ min: 1, max: 64 }))
    .option('--label <label>', 'how the runners appear on claude.ai')
    .option('--mcp <on|off>', "give sessions Vespiary's MCP server")
    .option(
      '--secret <value>',
      'replace the environment secret: -, @file or env:NAME'
    )
    .option('--option <key=value>', 'a kind option (repeatable)', keyValue)
    .option('--count <n>', 'GitHub: warm runners', intArg({ min: 1, max: 64 }))
    .description("change a pool's size, label, MCP access, options or secret");

  githubFlags(set);
  bind(io, clientOptions(set, { yes: true }), async (ctx, pool) => {
    const secret = await secretOption(ctx);
    const client = await ctx.client();
    const patch = {
      instances: ctx.opts.instances ?? ctx.opts.count,
      label: ctx.opts.label,
      mcp: ctx.opts.mcp === undefined ? undefined : parseBoolean(ctx.opts.mcp),
      options: kindOptionValues(ctx),
    };
    const changes = Object.values(patch).some(value => value !== undefined);

    if (!changes && secret === undefined) {
      throw invalid(
        'nothing to change: pass --instances, --label, --mcp, --option, a GitHub flag or a secret'
      );
    }

    let body = null;
    let note = null;

    if (changes) {
      const changed = await patchPool(ctx, client, pool, patch);

      ({ body, note } = changed);
    }

    if (secret !== undefined) {
      body = await client.put(`/runners/${enc(pool)}/secret`, { secret });
    }

    ctx.out.result(body, data => {
      ctx.out.success(`updated ${data.name}`);
      printWarnings(ctx, data);

      if (note) {
        ctx.out.warn(note);
      }
    });
  });
};

/**
 * Registers `runners rm`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} runners - The `runners` command
 * @returns {void}
 */
const registerRemove = (io, runners) => {
  const rm = runners
    .command('rm')
    .alias('remove')
    .argument('<pool>', 'pool name or id')
    .option('--delete-secret', 'also delete the stored environment secret')
    .description('remove a stopped pool and revoke its MCP tokens');

  bind(io, clientOptions(rm, { yes: true }), async (ctx, pool) => {
    const client = await ctx.client();
    const current = await client.get(`/runners/${enc(pool)}`);

    await ctx.confirm(
      current.kind === 'codex'
        ? `Remove runner pool ${pool}? Its node resets every instance: their ChatGPT logins, paired devices and files are deleted.`
        : `Remove runner pool ${pool}?`
    );

    const query = ctx.opts.deleteSecret ? '?deleteSecret=true' : '';

    await client.delete(`/runners/${enc(pool)}${query}`);
    ctx.out.result({ pool, deleted: true }, () =>
      ctx.out.success(`removed ${pool}`)
    );
  });
};

/**
 * Registers the lifecycle actions. A stop that would end live sessions
 * names them and asks first.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} runners - The `runners` command
 * @returns {void}
 */
const registerActions = (io, runners) => {
  for (const [action, description] of ACTIONS) {
    const command = runners
      .command(action)
      .argument('<target>', POOL)
      .description(description);

    bind(io, clientOptions(command, { yes: true }), async (ctx, target) => {
      const { pool, slot } = parseTarget(target);
      const client = await ctx.client();
      const current = await client.get(`/runners/${enc(pool)}`);
      const force = await confirmEnding(ctx, current, {
        action,
        slot,
        target,
      });

      const body = await client.post(`/runners/${enc(pool)}/${action}`, {
        slot,
        force,
      });

      ctx.out.result(body, data =>
        ctx.out.success(
          `${target}: ${action} requested (desired ${data.desired}); the node acts within a tick`
        )
      );
    });
  }
};

/**
 * Registers `vespiary runners`: remote runner pools.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerRunnerCommands = (io, program) => {
  const runners = program
    .command('runners')
    .description(
      'remote runners: claude.ai sessions, GitHub Actions jobs and Codex remote control (experimental) on your nodes'
    );

  registerReads(io, runners);
  registerDiagnostics(io, runners);
  registerChanges(io, runners);
  registerSet(io, runners);
  registerRemove(io, runners);
  registerActions(io, runners);
  registerCodexRunnerCommands(io, runners);
};
