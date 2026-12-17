import { invalid } from '#core/errors.mjs';

import { intArg, list } from '../arguments.mjs';
import { readSecret } from '../input.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext } from '../types.d.ts' */

/**
 * The duration of a job, in minutes and seconds.
 *
 * @param {any} job - The job
 * @returns {string} The duration, or empty
 */
const durationOf = job => {
  if (!job?.startedAt) {
    return '';
  }

  const seconds = Math.max(
    Math.round(((job.endedAt ?? Date.now()) - job.startedAt) / 1000),
    0
  );

  return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`;
};

/**
 * A field of a slot's status, or of its current job.
 *
 * @param {string} key - The field; `job.` reads the job's
 * @returns {(row: any) => any} The getter
 */
const statusField = key => {
  const [first = '', second] = key.split('.');

  /**
   * Reads the field from a slot.
   *
   * @param {any} row - The slot
   * @returns {any} The value, or null
   */
  const get = row => {
    const value = row.status?.[first];

    return (second ? value?.[second] : value) ?? null;
  };

  return get;
};

/**
 * How long a slot's current job has run.
 *
 * @param {any} row - The slot
 * @returns {string} The duration, or empty
 */
const slotDuration = row => durationOf(row.status?.job);

/**
 * A job's result, with who ended it when Vespiary did.
 *
 * @param {any} row - The job
 * @returns {string} The result
 */
const jobResult = row =>
  row.cancelledBy ? `${row.result} (${row.cancelledBy})` : row.result;

/** @type {Column[]} */
const RUNNER_COLUMNS = [
  { key: 'slot', from: 'n', align: 'right' },
  { key: 'state', get: statusField('state') },
  { key: 'runner', get: statusField('runnerName') },
  { key: 'repo', get: statusField('job.repo') },
  { key: 'workflow', get: statusField('job.workflow') },
  { key: 'for', get: slotDuration, align: 'right' },
  {
    key: 'memory',
    get: statusField('memoryBytes'),
    format: 'bytes',
    align: 'right',
  },
  { key: 'job', get: statusField('job.url') },
];

/** @type {Column[]} */
const JOB_COLUMNS = [
  { key: 'slot', align: 'right' },
  { key: 'started', from: 'startedAt', format: 'time' },
  { key: 'for', get: durationOf, align: 'right' },
  { key: 'result', get: jobResult },
  { key: 'repo' },
  { key: 'workflow' },
  { key: 'job', from: 'url' },
];

/**
 * Adds the GitHub Actions options to `runners add` or `set`.
 *
 * @param {Command} command - The command
 * @returns {Command} The command
 */
export const githubFlags = command =>
  command
    .option('--scope <scope>', 'GitHub: org:<org> or repo:<owner>/<repo>')
    .option('--group <name>', 'GitHub: the organization runner group')
    .option(
      '--labels <labels>',
      'GitHub: extra runner labels, comma-separated',
      list
    )
    .option('--work-folder <dir>', 'GitHub: work folder inside the runner')
    .option('--memory <size>', 'GitHub: memory per runner, such as 8G')
    .option('--cpu <percent>', 'GitHub: CPU per runner, such as 400%')
    .option(
      '--disk-floor <gb>',
      'GitHub: no new runner below this much free disk',
      intArg({ min: 1, max: 100_000 })
    )
    .option(
      '--job-timeout <minutes>',
      'GitHub: cancel a job after this long',
      intArg({ min: 1, max: 7200 })
    )
    .option(
      '--persistent',
      'GitHub: keep registrations between jobs (no cleanup between them)'
    )
    .option('--allow-public', 'GitHub: let public repositories use the runners')
    .option(
      '--allow-internal',
      'GitHub: let internal repositories use the runners'
    )
    .option(
      '--account <label>',
      'GitHub: a git account (GitHub App or token) to register with, instead of a credential of its own; none to stop using one'
    )
    .option('--app-id <id>', 'GitHub App id (with --app-key)')
    .option('--app-key <value>', 'GitHub App private key: @file, - or env:NAME')
    .option(
      '--installation-id <id>',
      "the App's installation (default: looked up for the scope)",
      intArg({ min: 1, max: Number.MAX_SAFE_INTEGER })
    )
    .option(
      '--github-token <value>',
      'a fine-grained token instead of an App: -, @file or env:NAME'
    );

/**
 * The GitHub options given on the command line; the rest keep their stored
 * values or defaults.
 *
 * @param {Record<string, any>} opts - The parsed options
 * @returns {Record<string, unknown>} The options
 */
export const githubOptionValues = opts => {
  /** @type {Record<string, unknown>} */
  const values = {
    scope: opts.scope,
    group: opts.group,
    labels: opts.labels,
    workFolder: opts.workFolder,
    memory: opts.memory,
    cpu: opts.cpu,
    diskFloorGb: opts.diskFloor,
    jobTimeoutMin: opts.jobTimeout,
    persistent: opts.persistent,
    allowPublic: opts.allowPublic,
    allowInternal: opts.allowInternal,
    account: opts.account === 'none' ? null : opts.account,
  };

  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined)
  );
};

/**
 * The GitHub credential from `--app-id` and `--app-key`, or `--github-token`, as
 * the JSON the daemon stores. Never echoed.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<string | undefined>} The credential, or undefined
 */
export const githubCredential = async ctx => {
  const { opts } = ctx;

  if (opts.githubToken !== undefined && opts.appId !== undefined) {
    throw invalid('pass --github-token or --app-id with --app-key, not both');
  }

  if (opts.githubToken !== undefined) {
    const token = await readSecret({
      io: ctx.io,
      out: ctx.out,
      flag: '--github-token',
      value: opts.githubToken,
      label: 'GitHub token',
    });

    return JSON.stringify({ type: 'token', token });
  }

  if (opts.appId === undefined) {
    return undefined;
  }

  if (opts.appKey === undefined || !/^\d+$/.test(String(opts.appId))) {
    throw invalid('--app-id takes the numeric App id, with --app-key');
  }

  const privateKey = await readSecret({
    io: ctx.io,
    out: ctx.out,
    flag: '--app-key',
    value: opts.appKey,
    label: 'GitHub App private key',
  });

  return JSON.stringify({
    type: 'app',
    appId: Number(opts.appId),
    privateKey,
    ...(opts.installationId ? { installationId: opts.installationId } : {}),
  });
};

/**
 * Prints what a GitHub pool's options loosen.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} pool - The pool
 * @returns {void}
 */
export const printWarnings = (ctx, pool) => {
  for (const warning of pool.warnings ?? []) {
    ctx.out.warn(warning);
  }
};

/**
 * The key facts of a GitHub pool.
 *
 * @param {any} pool - The pool
 * @returns {[string, unknown][]} The pairs
 */
const githubPairs = pool => {
  const status = pool.status ?? {};
  const until = status.runner?.deprecatesAt;
  const deprecates = until
    ? ` (GitHub stops giving it jobs ${new Date(until).toISOString().slice(0, 10)})`
    : '';
  let credential = pool.hasSecret
    ? `set (version ${pool.secretVersion})`
    : 'none';

  if (pool.options.account) {
    credential = `git account ${pool.options.account}${pool.hasSecret ? ', own credential unused' : ''}`;
  }

  return [
    ['name', pool.name],
    ['id', pool.id],
    ['node', pool.nodeId],
    ['desired', pool.desired],
    ['state', status.state ?? 'unknown'],
    ['busy', `${status.busy ?? 0} of ${pool.instances}`],
    ['scope', pool.options.scope],
    ['group', pool.options.group],
    ['labels', (pool.options.labels ?? []).join(', ') || '-'],
    ['runner', `${status.runner?.version ?? 'not cached yet'}${deprecates}`],
    ['credential', credential],
    ['problems', (status.problems ?? []).join(', ') || 'none'],
  ];
};

/**
 * Prints a GitHub pool: its scope and runner, each slot's runner and job,
 * and its recent jobs.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} pool - The pool
 * @returns {void}
 */
export const printGithubPool = (ctx, pool) => {
  const status = pool.status ?? {};

  ctx.out.pairs(githubPairs(pool));
  printWarnings(ctx, pool);

  if (status.lastError) {
    ctx.out.warn(`last error: ${status.lastError}`);
  }

  ctx.out.table(pool.slots ?? [], RUNNER_COLUMNS, { empty: 'no slots' });
  ctx.out.line('');
  ctx.out.line('recent jobs');
  ctx.out.table((pool.jobs ?? []).slice(0, 10), JOB_COLUMNS, {
    empty: 'no jobs yet',
  });
};
