import { setTimeout as sleep } from 'node:timers/promises';

import { choice } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { formatBytes } from '../format.mjs';
import { onInterrupt } from '../interrupt.mjs';
import { CliExit } from '../prompts.mjs';
import { askTerms } from '../terms.mjs';

/** @import { Command } from 'commander' */
/** @import { Client, Column, CommandContext, Io, Output } from '../types.d.ts' */

const NODE_OPTION =
  'a node by id or name: a satellite over its tunnel (default: this node)';

const RUNTIMES = ['ollama', 'mlx'];

const TAGS = ['tools', 'thinking', 'vision', 'embedding'];

/** How often `models pull` asks how the pull is going. */
const PULL_POLL_MS = 1000;

/** How many answers in a row may fail before `models pull` gives up: 5 min. */
const PULL_MISSES_ALLOWED = 300;

/** @type {Column[]} */
const INSTALLED_COLUMNS = [
  { key: 'runtime' },
  { key: 'name', max: 60 },
  { key: 'size', from: 'sizeBytes', format: 'bytes', align: 'right' },
  { key: 'detail' },
  { key: 'pulled', from: 'modifiedAt', format: 'time' },
  { key: 'last used', from: 'lastUsedAt', format: 'time' },
  { key: 'loaded', format: 'flag' },
];

/** @type {Column[]} */
const CATALOGUE_COLUMNS = [
  { key: 'runtime' },
  { key: 'model', max: 60 },
  { key: 'size', from: 'sizeBytes', format: 'bytes', align: 'right' },
  { key: 'needs', from: 'requiredBytes', format: 'bytes', align: 'right' },
  { key: 'tags' },
  { key: 'license', max: 24 },
  { key: 'fits', max: 60 },
];

/**
 * The catalogue as one row per size, with where it runs on its GPU.
 *
 * @param {any[]} models - The catalogue entries
 * @returns {any[]} The rows
 */
const catalogueRows = models =>
  models.flatMap(model =>
    model.variants.map((/** @type {any} */ variant) => ({
      runtime: model.runtime,
      model: variant.id,
      sizeBytes: variant.sizeBytes,
      requiredBytes: variant.requiredBytes,
      tags: model.tags.join(', '),
      license: model.license,
      fits: variant.fits
        .filter((/** @type {any} */ fit) => fit.level === 'gpu')
        .map((/** @type {any} */ fit) => fit.node)
        .join(', '),
    }))
  );

/**
 * Prints each node's models, or why it could not be asked.
 *
 * @param {Output} out - The output
 * @param {any[]} nodes - The nodes' entries
 * @returns {void}
 */
const printInstalled = (out, nodes) => {
  for (const entry of nodes) {
    out.line(out.style('bold', entry.node.name));

    if (entry.error) {
      out.warn(entry.error);
      continue;
    }

    const rows = entry.runtimes.flatMap((/** @type {any} */ runtime) =>
      runtime.models.map((/** @type {any} */ model) => ({
        runtime: runtime.runtime,
        ...model,
      }))
    );

    out.table(rows, INSTALLED_COLUMNS, { empty: 'no local models' });
    out.line();
  }
};

/**
 * A pull's progress as one line.
 *
 * @param {any} pull - The pull
 * @returns {string} `pulling 4.1 GiB of 5.2 GiB (79%)`
 */
const pullLine = pull => {
  if (!pull.totalBytes) {
    return pull.status;
  }

  const pct = Math.floor((pull.completedBytes / pull.totalBytes) * 100);

  return `${pull.status}: ${formatBytes(pull.completedBytes)} of ${formatBytes(pull.totalBytes)} (${pct}%)`;
};

/**
 * How a node answered about a pull: its pull, or why there is none.
 *
 * @param {Client} client - The daemon
 * @param {{ node: string, runtime: string, model: string }} request - The
 * node's id and the model
 * @returns {Promise<{ pull?: any, error?: string }>} The pull, the node's
 * error, or neither when the node no longer lists the pull
 */
const currentPull = async (client, { node, runtime, model }) => {
  const body = await client.get('/models', { node });
  const entry = body.nodes[0];

  if (!entry || entry.error) {
    return { error: entry?.error ?? 'the node did not answer' };
  }

  const pull = entry.pulls.find(
    (/** @type {any} */ known) =>
      known.runtime === runtime && known.model === model
  );

  return { pull };
};

/**
 * Follows a pull until it ends, printing its progress when it changes. A node
 * that does not answer for a while, such as a satellite whose tunnel
 * reconnects, is asked again; a pull the node no longer lists is an error,
 * never a success.
 *
 * @param {CommandContext} ctx - The command context
 * @param {{ client: Client, node: string, pull: any }} input - The daemon,
 * the node's id and the pull as it started
 * @returns {Promise<any>} The finished pull
 */
export const followPull = async (ctx, { client, node, pull: started }) => {
  using interrupt = onInterrupt();
  let pull = started;
  let shown = '';
  let misses = 0;

  while (pull.state === 'running') {
    const line = pullLine(pull);

    if (line !== shown && !ctx.out.json) {
      shown = line;
      ctx.out.info(line);
    }

    try {
      await sleep(PULL_POLL_MS, undefined, { signal: interrupt.signal });
    } catch {
      throw new CliExit(
        130,
        'stopped following: the pull goes on, see vespiary models ls'
      );
    }

    const answer = await currentPull(client, { node, ...started });

    if (answer.error) {
      misses += 1;

      if (misses > PULL_MISSES_ALLOWED) {
        throw new CliExit(
          1,
          `lost track of the pull: ${answer.error}; see vespiary models ls`
        );
      }

      if (misses === 1) {
        ctx.out.warn(`${answer.error}: asking again`);
      }

      continue;
    }

    if (!answer.pull) {
      throw new CliExit(
        1,
        'the pull is no longer listed: see vespiary models ls'
      );
    }

    misses = 0;
    pull = answer.pull;
  }

  return pull;
};

/**
 * Registers `vespiary models`: browse the model catalogue, and list, pull and
 * remove the local models on each node.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerModelCommands = (io, program) => {
  const models = program
    .command('models')
    .description('local models: the catalogue, and what each node has');

  const ls = models
    .command('ls')
    .option('--node <id>', 'one node by id or name (default: every node)')
    .description('the models each node has, with size and last use');

  bind(io, clientOptions(ls), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/models', { node: ctx.opts.node });

    ctx.out.result(body, data => printInstalled(ctx.out, data.nodes));
  });

  const search = models
    .command('search')
    .argument('[words...]', 'words to match in names, families and tags')
    .option(
      '--runtime <id>',
      'only ollama or mlx',
      choice(RUNTIMES, '--runtime')
    )
    .option(
      '--tag <tag>',
      'only models with a capability: tools, thinking, vision or embedding',
      choice(TAGS, '--tag')
    )
    .description('the catalogue, with the nodes each size fits on the GPU');

  bind(io, clientOptions(search), async (ctx, words) => {
    const client = await ctx.client();
    const body = await client.get('/models/catalogue', {
      q: words.join(' ') || undefined,
      runtime: ctx.opts.runtime,
      tag: ctx.opts.tag,
    });

    ctx.out.result(body, data =>
      ctx.out.table(catalogueRows(data.models), CATALOGUE_COLUMNS, {
        empty: 'no model matches',
      })
    );
  });

  registerPull(io, models);
  registerRemove(io, models);
};

/**
 * Selects the runtime and node for an operation on a model.
 *
 * @param {Command} command - The model command
 * @returns {Command} The command with runtime and node options
 */
const modelRuntimeOptions = command =>
  command
    .option(
      '--runtime <id>',
      'ollama (default) or mlx',
      choice(RUNTIMES, '--runtime')
    )
    .option('--node <id>', NODE_OPTION);

/**
 * Registers `models pull`, which follows the pull unless `--no-wait`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} models - The `models` command
 * @returns {void}
 */
const registerPull = (io, models) => {
  const pull = modelRuntimeOptions(
    models
      .command('pull')
      .argument('<model>', 'such as qwen3:8b, or a Hugging Face repo for MLX')
  )
    .option('--no-wait', 'start the pull and return')
    .description('download a model onto a node');

  bind(
    io,
    clientOptions(
      pull.option('--accept-terms', 'accept model and service terms')
    ),
    async (ctx, model) => {
      const client = await ctx.client();
      const runtime = ctx.opts.runtime ?? 'ollama';
      const receipt = await askTerms(ctx, runtime);
      const started = await client.post('/models/pull', {
        ...receipt,
        node: ctx.opts.node,
        runtime,
        model,
      });
      let finished = started.pull;

      if (ctx.opts.wait) {
        finished = await followPull(ctx, {
          client,
          node: started.node.id,
          pull: started.pull,
        });
      }

      if (finished.state === 'failed') {
        throw new CliExit(1, `pulling ${model} failed: ${finished.error}`);
      }

      ctx.out.result({ pull: finished }, () =>
        ctx.out.success(
          ctx.opts.wait
            ? `${model} is ready: vespiary swarm use ${runtime}:${model}`
            : `pulling ${model}: see vespiary models ls`
        )
      );
    }
  );
};

/**
 * Registers `models rm`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} models - The `models` command
 * @returns {void}
 */
const registerRemove = (io, models) => {
  const rm = modelRuntimeOptions(
    models.command('rm').argument('<model>', 'the model to remove')
  ).description('delete a model from a node');

  bind(io, clientOptions(rm), async (ctx, model) => {
    const client = await ctx.client();
    const body = await client.post('/models/remove', {
      node: ctx.opts.node,
      runtime: ctx.opts.runtime ?? 'ollama',
      model,
    });

    ctx.out.result(body, data =>
      data.removed
        ? ctx.out.success(`removed ${model}`)
        : ctx.out.info(`${model} was not there`)
    );
  });
};
