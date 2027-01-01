import { invalid } from '#core/errors.mjs';
import { namesById } from '#core/text.mjs';
import { acpUse } from '#web/lib/acp-use.mjs';
import { gateFailureSummary } from '#web/lib/gate-failure.mjs';
import { cpuRows } from '#web/lib/job-cpu.mjs';
import { readPush } from '#web/lib/push-outcome.mjs';

import { enc } from './arguments.mjs';
import {
  escapeLines,
  formatBytes,
  formatProvider,
  formatTime,
} from './format.mjs';
import { onInterrupt } from './interrupt.mjs';

/** @import { JobWait } from '#services/queue/types.d.ts' */
/**
 * @import {
 *   Client,
 *   Column,
 *   CommandContext,
 *   Output,
 *   StyleFormat,
 * } from './types.d.ts'
 */

/** @type {Record<string, StyleFormat>} */
const STATE_COLORS = {
  succeeded: 'green',
  failed: 'red',
  cancelled: 'red',
  running: 'cyan',
  leased: 'cyan',
  parked: 'yellow',
};

/** @type {Column[]} */
const JOB_COLUMNS = [
  { key: 'id' },
  { key: 'state', from: 'stateText' },
  { key: 'priority', label: 'prio', align: 'right' },
  { key: 'project', from: 'projectName' },
  { key: 'provider', from: 'providerText' },
  { key: 'attempts', label: 'try', from: 'tries' },
  { key: 'updated', from: 'updatedAt', format: 'time' },
  { key: 'title', max: 60 },
];

/** @type {Column[]} */
const QUEUE_COLUMNS = [
  { key: 'position', label: '#', align: 'right' },
  ...JOB_COLUMNS,
];

/**
 * The view a list command asks for: a table needs no prompts or reports,
 * while `--json` keeps printing every field.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {'summary' | undefined} The view, undefined for the full one
 */
export const listViewOf = ctx => (ctx.opts.json ? undefined : 'summary');

/**
 * Pins a destructive job filter to one project before counting and confirming.
 *
 * @param {Client} client - API client
 * @param {string} [ref] - Project id or name
 * @returns {Promise<{project?: string}>} The project filter
 */
export const projectFilter = async (client, ref) => {
  if (!ref) {
    return {};
  }
  const project = await client.get(`/projects/${enc(ref)}`);

  if (!project.id) {
    throw invalid(`project ${ref} not found`);
  }

  return { project: project.id };
};

/**
 * Project names by id from the daemon, for showing jobs.
 *
 * @param {Client} client - The daemon
 * @returns {Promise<Map<string, string>>} Project id → name
 */
export const fetchProjectNames = async client => {
  const body = await client.get('/projects');

  return namesById(body.projects);
};

/**
 * A queued job with its 1-based place in scheduling order, which only the
 * queue listing computes.
 *
 * @param {Client} client - The daemon
 * @param {any} job - The job
 * @returns {Promise<any>} The job, with `position` when it is queued
 */
export const withPosition = async (client, job) => {
  if (job.state !== 'queued') {
    return job;
  }

  const body = await client.get('/queue', {
    state: 'queued',
    view: 'summary',
  });
  const listed = body.jobs.find(
    (/** @type {any} */ candidate) => candidate.id === job.id
  );

  return { ...job, position: listed?.position ?? null };
};

/**
 * A job's state for a table, flagging a branch that was not pushed: a job can
 * succeed and still leave its work only on the node that ran it.
 *
 * @param {Output} out - The output
 * @param {any} job - The job
 * @returns {string} The styled state
 */
const stateText = (out, job) => {
  if (job.pushError || job.pushSkipped) {
    return out.style('yellow', `${job.state}, not pushed`);
  }

  return out.style(STATE_COLORS[job.state] ?? 'reset', job.state);
};

/** @param {any} job - Job being printed
 * @returns {[string, unknown][]} Error and where to find the check's output
 */
const errorFields = job => {
  const gate = gateFailureSummary(job);
  return gate
    ? [
        ['error', gate],
        ['check output', `vespiary jobs logs ${job.id}`],
      ]
    : [['error', job.error]];
};

/**
 * Prints jobs as a table, with their queue position when asked.
 *
 * @param {Output} out - The output
 * @param {{ jobs: any[], names: Map<string, string>, position?: boolean }}
 * options - The jobs, project names by id, and whether to show the queue
 * position
 * @returns {void}
 */
export const printJobTable = (out, { jobs, names, position }) => {
  const rows = jobs.map(job => ({
    ...job,
    stateText: stateText(out, job),
    projectName: names.get(job.projectId) ?? job.projectId,
    providerText: formatProvider(job),
    tries: `${job.attempts}/${job.maxAttempts}`,
  }));

  out.table(rows, position ? QUEUE_COLUMNS : JOB_COLUMNS, { empty: 'no jobs' });
};

/**
 * Prints where a page of jobs sits and the options that page further.
 *
 * @param {Output} out - The output
 * @param {{ jobs: any[], total?: number, offset?: number }} page - The jobs,
 * how many match and how many of those are newer than the page
 * @returns {void}
 */
export const printPageNote = (out, { jobs, total, offset = 0 }) => {
  if (jobs.length === 0 || total === undefined) {
    return;
  }

  const last = offset + jobs.length;
  const hints = [
    last < total ? `older: --before ${jobs.at(-1).id}` : null,
    offset > 0 ? `newer: --after ${jobs[0].id}` : null,
  ].filter(Boolean);
  const more = hints.length > 0 ? ` (${hints.join(', ')})` : '';

  out.line(out.style('dim', `${offset + 1}-${last} of ${total}${more}`));
};

/**
 * Says when and why a job was cancelled that had ended before.
 *
 * @param {any} job - The job
 * @returns {[string, unknown][]} Cancel details
 */
const cancelDetails = ({ metadata }) => {
  const cancelled = metadata?.cancelled;

  return cancelled
    ? [['cancelled', `${formatTime(cancelled.at)}: ${cancelled.reason}`]]
    : [];
};

/**
 * Says where finished work is when its branch was not pushed, why, and what
 * to do for that cause.
 *
 * @param {any} job - The job
 * @returns {[string, unknown][]} Push details
 */
const pushDetails = job => {
  const push = readPush(job);
  if (!push) {
    return [];
  }
  /** @type {[string, unknown][]} */
  const rows = [['not pushed', push.reason]];
  if (push.node) {
    rows.unshift(['saved on', `node ${push.node}`]);
  }
  if (push.next) {
    rows.push(['next step', push.next]);
  }
  return rows;
};

/**
 * @param {any} r - Resource snapshot
 * @returns {[string,unknown][]} Rows for jobs show
 */
const resourceRows = r => {
  /** @type {[string, unknown][]} */
  const resources = [];
  if (r) {
    if (r.waitingForMemory) {
      resources.push(['queue', 'waiting for memory']);
    }
    if (r.heldByMemoryLimit) {
      resources.push(['state', 'held by its own memory limit']);
    }
    resources.push(
      ['memory', `${formatBytes(r.memoryBytes)} / ${formatBytes(r.memoryMax)}`],
      ['tasks', `${r.tasks ?? '-'} / ${r.tasksMax ?? '-'}`],
      ['limits', r.limitState ?? 'unknown']
    );
    if (r.detached) {
      resources.push(['limits', 'process tree sample, limits unverified']);
    }
  }
  return resources;
};

/**
 * @param {any} job - The job
 * @returns {[string,unknown][]} One row for each answer it waits for
 */
const waitRows = job => [
  ...(job.waitsForLanding ? [['waits for', job.waitsForLanding]] : []),
  ...(job.waits ?? []).map((/** @type {JobWait} */ wait) => [
    'waits for',
    `${wait.kind === 'runner' ? 'runner approval' : 'approval'} ${wait.ref ?? wait.id}${wait.state ? ` (${wait.state})` : ''}`,
  ]),
];

/**
 * Prints one job in detail.
 *
 * @param {Output} out - The output
 * @param {any} job - The job
 * @param {Map<string, string>} names - Project names by id
 * @returns {void}
 */
export const printJob = (out, job, names) => {
  const resources = resourceRows(job.resources);
  const position =
    job.state === 'queued'
      ? [/** @type {[string, unknown]} */ (['position', job.position])]
      : [];
  out.pairs([
    ['id', job.id],
    ['title', job.title],
    ['state', readPush(job) ? `${job.state}, not pushed` : job.state],
    ...waitRows(job),
    ['project', names.get(job.projectId) ?? job.projectId],
    ['kind', job.kind],
    ['provider', formatProvider(job)],
    ['account', job.accountId ?? 'Automatic'],
    ['account used', job.metadata?.usedAccountId],
    [
      'account hold',
      job.accountHoldUntil
        ? `${job.accountHold}, ends ${formatTime(job.accountHoldUntil)}`
        : job.accountHold,
    ],
    ['reported model', job.metadata?.model],
    ['ACP adapter', acpUse(job.metadata?.acp)],
    ['effort', job.effort ?? 'CLI default'],
    ...(typeof job.metadata?.fallback?.reason === 'string'
      ? [
          /** @type {[string, unknown]} */ ([
            'fallback',
            job.metadata.fallback.reason,
          ]),
        ]
      : []),
    ['mode', job.mode],
    ['priority', job.priority],
    ...position,
    ...resources,
    ...cpuRows(job),
    ['attempts', `${job.attempts}/${job.maxAttempts}`],
    ['branch', job.branch],
    ['base', job.baseRef],
    ['labels', job.labels],
    ['node', job.leaseNode],
    ['created', `${formatTime(job.createdAt)} by ${job.createdBy}`],
    ['started', formatTime(job.startedAt)],
    ['finished', formatTime(job.finishedAt)],
    ['exit code', job.exitCode],
    ...errorFields(job),
    ...cancelDetails(job),
    ...pushDetails(job),
    ['summary', job.resultSummary],
    ...(job.metadata?.rerunOf
      ? [/** @type {[string, unknown]} */ (['rerun of', job.metadata.rerunOf])]
      : []),
  ]);
};

/**
 * Shows one job with its project name and queue position.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} route - The job's route, e.g. `/jobs/<id>`
 * @returns {Promise<void>}
 */
export const showJob = async (ctx, route) => {
  const client = await ctx.client();
  const found = await client.get(route);
  const job = await withPosition(client, found);
  const names = await fetchProjectNames(client);

  ctx.out.result(job, data => printJob(ctx.out, data, names));
};

/**
 * Follows an SSE `chunk`/`end` stream of a job file to stdout until the job
 * finishes or Ctrl-C.
 *
 * @param {CommandContext} ctx - The command context
 * @param {{ client: Client, path: string, tail: number }} options - The
 * daemon, the file's route and how many lines to start with
 * @param {(text:string)=>void} [write] - Optional stream renderer
 * @returns {Promise<void>}
 */
export const followFile = async (
  ctx,
  { client, path, tail },
  write = text => ctx.io.stdout.write(escapeLines(text))
) => {
  using interrupt = onInterrupt();
  const events = client.stream(path, {
    query: { tail, follow: true },
    signal: interrupt.signal,
  });

  for await (const event of events) {
    if (event.event === 'end') {
      break;
    }

    if (event.event === 'chunk') {
      write(JSON.parse(event.data).text);
    }
  }
};
