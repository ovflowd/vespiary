import { invalid } from '#core/errors.mjs';
import { findKind, removalText, RUNNER_KIND_IDS } from '#runners/kinds.mjs';

import { choice, enc, examples, intArg, keyValue } from '../arguments.mjs';
import { CHECK_MARKS } from '../constants.mjs';
import { bind, clientOptions } from '../context.mjs';
import { askTerms } from '../terms.mjs';
import { parseBoolean } from '../values.mjs';
import { registerCodexRunnerCommands } from './runners-codex.mjs';
import { githubFlags, printWarnings } from './runners-github.mjs';
import { kindOptionValues, secretOption } from './runners-input.mjs';
import { confirmEnding, patchPool, restartNote } from './runners-live.mjs';
import { POOL_COLUMNS, printPool } from './runners-print.mjs';

/** @import { Command } from 'commander' */
/** @import { CommandContext, Io } from '../types.d.ts' */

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
 * Splits `<pool>/<slot>` into its parts.
 *
 * @param {string} target - The pool, or pool and slot
 * @returns {{ pool: string, slot: number | undefined }} The parts
 */
const parseTarget = target => {
  const match = /^(.+)\/(\d+)$/.exec(target);

  if (!match) {
    return { pool: target, slot: undefined };
  }

  return { pool: String(match[1]), slot: Number(match[2]) };
};

/**
 * What to run after adding a Codex pool: sign an instance in, start, pair.
 *
 * @param {string} name - The pool
 * @returns {string} The commands
 */
const codexNextSteps = name =>
  `vespiary runners login ${name}/1, vespiary runners start ${name}, vespiary runners pair ${name}/1`;

/**
 * What to run after `runners add`, by kind; others only start.
 *
 * @type {Map<string, (name: string) => string>}
 */
const NEXT_STEPS = new Map([['codex', codexNextSteps]]);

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
        empty: `no runner pools (vespiary runners add ${RUNNER_KIND_IDS.join('|')} --node <id>)`,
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
        const state = /** @type {keyof typeof CHECK_MARKS} */ (
          check.status ?? (check.ok ? 'ok' : 'fail')
        );
        const [color, mark] = CHECK_MARKS[state];

        ctx.out.line(
          `${ctx.out.style(color, mark)} ${check.name}: ${check.detail}`
        );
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
  const receipt = await askTerms(
    ctx,
    kind === 'github' ? 'github-actions' : kind
  );
  const pool = await client.post('/runners', {
    ...receipt,
    kind,
    node: ctx.opts.node,
    instances,
    name: ctx.opts.name,
    label: ctx.opts.label,
    // Kinds without MCP (GitHub) store it off whatever is asked.
    mcp: ctx.opts.mcp,
    secret,
    options: kindOptionValues(ctx) ?? {},
  });

  ctx.out.result(pool, data => {
    const unit = findKind(data.kind)?.unit ?? 'slot';
    const next =
      NEXT_STEPS.get(data.kind)?.(data.name) ??
      `vespiary runners start ${data.name}`;

    ctx.out.success(`added ${data.name} (${data.instances} ${unit}s, stopped)`);
    printWarnings(ctx, data);
    ctx.out.line(`  next: ${next}`);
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
      'the node that runs it (see vespiary nodes ls); a satellite for github pools only'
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
    .option(
      '--label <label>',
      'how the runners appear on claude.ai: one word, no spaces'
    )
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
    'vespiary runners add github --node n_gpusat --scope org:acme --labels gpu --count 2 --account acme-ci   # on a satellite',
  ]);
  bind(
    io,
    clientOptions(
      add.option('--accept-terms', 'accept service terms and usage policies')
    ),
    addPool
  );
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
    .option(
      '--label <label>',
      'how the runners appear on claude.ai: one word, no spaces'
    )
    .option('--mcp <on|off>', "give sessions Vespiary's MCP server")
    .option(
      '--secret <value>',
      'replace the environment secret: -, @file or env:NAME'
    )
    .option(
      '--option <key=value>',
      'a kind option (repeatable); key= puts it back to its default',
      keyValue
    )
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

    let body;
    let note = null;

    if (changes) {
      const changed = await patchPool(ctx, client, pool, { patch, secret });

      ({ body, note } = changed);
    } else {
      body = await client.put(`/runners/${enc(pool)}/secret`, { secret });
      note = restartNote(body, {}, true);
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
    .option('--delete-secret', "also delete the pool's stored secret")
    .description('remove a stopped pool and revoke its MCP tokens');

  bind(io, clientOptions(rm, { yes: true }), async (ctx, pool) => {
    const client = await ctx.client();
    const current = await client.get(`/runners/${enc(pool)}`);
    // A kind this Vespiary does not know (a newer member's) names no secret.
    const label = findKind(current.kind)?.secret?.label;
    const secret =
      current.hasSecret && label
        ? ` The stored ${label} ${ctx.opts.deleteSecret ? 'is deleted too' : 'stays (--delete-secret deletes it)'}.`
        : '';

    await ctx.confirm(
      `Remove runner pool ${pool}? ${removalText(current.kind)}${secret}`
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
