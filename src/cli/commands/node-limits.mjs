import { InvalidArgumentError } from 'commander';

import { enc, examples, intArg } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { formatBytes } from '../format.mjs';
import { passkeyOptions } from '../passkey-session.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io } from '../types.d.ts' */

/**
 * Lets `''` through, which takes a value away. A parser cannot answer null:
 * commander reads that as `''` anyway.
 *
 * @param {(value: string) => string | number} parse - Reads any other value
 * @returns {(value: string) => string | number} The parser
 */
const orNone = parse => value => (value === '' ? value : parse(value));

/**
 * @param {string} value - What was typed
 * @returns {number} It as a number
 */
const number = value => {
  const parsed = Number(value);

  if (!Number.isFinite(parsed)) {
    throw new InvalidArgumentError('must be a number');
  }

  return parsed;
};

const count = orNone(intArg({ min: 0 }));
const size = orNone(value => value.toUpperCase());
const fraction = orNone(number);

/** Each value: its name in the API, its flag, how it is read and what it is. */
const LIMITS = /** @type {const} */ ([
  ['jobs', '--jobs <n>', count, 'jobs at once; 0 takes no new jobs'],
  [
    'maxTotal',
    '--max-total <size>',
    size,
    'memory for all jobs, such as 32G or 75%',
  ],
  [
    'reserveForHost',
    '--reserve-for-host <size>',
    size,
    'memory left for the host',
  ],
  ['memoryMax', '--memory-max <size>', size, 'memory per job, such as 8G'],
  ['cores', '--cores <n>', fraction, 'processor cores per job'],
  ['tasksMax', '--tasks-max <n>', count, 'processes per job'],
  [
    'loadPerCpu',
    '--load-per-cpu <n>',
    fraction,
    'load per core above which the node takes no new job',
  ],
]);

/** @type {Column[]} */
const COLUMNS = [
  { key: 'limit' },
  { key: 'set', label: 'set here' },
  { key: 'own', label: "node's own" },
  { key: 'inForce', label: 'in force' },
];

/**
 * A value as a table shows it. A size the installed unit holds is in bytes.
 *
 * @param {string} key - The value's name
 * @param {unknown} value - It
 * @returns {unknown} The cell
 */
const cell = (key, value) => {
  if (value === null || value === undefined) {
    return '-';
  }

  return key === 'memoryMax' && /^\d+$/.test(String(value))
    ? formatBytes(Number(value))
    : value;
};

/**
 * Says what keeps the node from running with what is set.
 *
 * @param {CommandContext} ctx - The command context
 * @param {{ values: Record<string, unknown>, report: any }} body - The answer
 * @returns {void}
 */
const notes = (ctx, { values, report }) => {
  if (!report) {
    ctx.out.warn('update the node first: its version takes none of these');

    return;
  }

  if (report.problem) {
    ctx.out.warn(`the node takes none of these. ${report.problem}`);

    return;
  }

  for (const key of report.above) {
    ctx.out.warn(
      `${key} is above what the installed service allows; run vespiary install service as root on the node to raise it`
    );
  }

  if (LIMITS.some(([key]) => values[key] !== report.applied[key])) {
    ctx.out.info('the node has not taken these yet');
  }
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {any} body - The answer of either route
 * @returns {void}
 */
const print = (ctx, body) => {
  ctx.out.result(body, ({ values, report }) => {
    const rows = LIMITS.map(([key]) => ({
      limit: key,
      set: cell(key, values[key]),
      own: cell(key, report?.own[key]),
      inForce: cell(key, report?.inForce[key]),
    }));

    ctx.out.table(rows, COLUMNS);
    notes(ctx, body);
  });
};

/**
 * What the node's values are after the change. The API replaces them all.
 *
 * @param {{ values: Record<string, unknown>, report: any }} current - Now
 * @param {Record<string, any>} opts - The command's options
 * @returns {Record<string, unknown>} What to set
 */
const changed = ({ values, report }, opts) => {
  const kept = opts.clear ? {} : { ...values };

  // Set before the node had an agent user, it would refuse every change.
  if (report?.isolated) {
    delete kept.tasksMax;
  }

  const given = LIMITS.map(([key]) => [key, opts[key]]).filter(
    ([, value]) => value !== undefined
  );

  return Object.fromEntries(
    Object.entries({ ...kept, ...Object.fromEntries(given) }).filter(
      ([, value]) => value !== ''
    )
  );
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The node
 * @returns {Promise<void>}
 */
const limits = async (ctx, id) => {
  const { opts } = ctx;
  const client = await ctx.client();
  const path = `/nodes/${enc(id)}/limits`;
  /** @type {{ headers?: Record<string, string> }} */
  let session = {};

  if (opts.session) {
    session = await passkeyOptions(ctx, client);
  }

  let body = await client.request('GET', path, session);

  if (opts.clear || LIMITS.some(([key]) => opts[key] !== undefined)) {
    body = await client.put(path, changed(body, opts), session);
  }

  print(ctx, body);
};

/**
 * Registers `nodes limits`: what a node may take of its machine.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} nodes - The `nodes` command
 * @returns {void}
 */
export const registerNodeLimits = (io, nodes) => {
  const command = nodes
    .command('limits')
    .argument('<id>', 'node id (see vespiary nodes ls)')
    .description(
      "show or set what a node may take of its machine, over its own config; '' takes one value away"
    );

  for (const [, flag, parse, description] of LIMITS) {
    command.option(flag, description, parse);
  }

  command
    .option('--clear', "use the node's own for every value not given here")
    .option(
      '--session <source>',
      'with --url, fresh owner passkey session from -, @file or env:NAME'
    );

  examples(command, [
    'vespiary nodes limits n_abc123',
    'vespiary nodes limits n_abc123 --jobs 2 --memory-max 8G',
    "vespiary nodes limits n_abc123 --jobs ''",
    'vespiary nodes limits n_abc123 --clear',
  ]);

  bind(io, clientOptions(command), limits);
};
