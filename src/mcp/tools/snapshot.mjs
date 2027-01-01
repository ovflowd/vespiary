import { reads } from '#access/feeds.mjs';
import { WORK_READS } from '#access/tags.mjs';
import {
  dmKnownBy,
  readScope,
  requestPosterOf,
  withVisibleParents,
} from '#api/auth/scope/visibility.mjs';
import { clusterView } from '#cluster/health.mjs';
import { startOfUtcDay } from '#core/clock.mjs';
import { quoteData } from '#core/text.mjs';
import { ago } from '#core/time.mjs';
import { KV } from '#orchestrator/constants.mjs';
import { doctorSummary } from '#orchestrator/doctor-policy.mjs';
import { describeReset } from '#providers/limits.mjs';
import { ACTIVE_STATES, USAGE_LIMITED_KV } from '#services/constants.mjs';
import { scrubText } from '#services/logs/redaction.mjs';
import { gateFailureSummary } from '#web/lib/gate-failure.mjs';

import { QUEUE_HEAD, UNACKED_SHOWN } from '../constants.mjs';
import { jobLine, jobSummary, WHOLE_JOB } from './job-view.mjs';
import { clip, isoTime } from './result.mjs';

/** @import { Approval, Board } from '../../services/models.d.ts' */
/** @import { JobCapacity } from '../../executor/types.d.ts' */
/** @import { UsageLimited } from '../../orchestrator/types.d.ts' */
/** @import { LeaderInfo, NodeHealth, NodeView } from '../../cluster/types.d.ts' */
/** @import { ObservedWindow } from '../../providers/types.d.ts' */
/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { Job,JobState, UsageTotals } from '#services/types.d.ts' */
/** @import { ToolCall } from '../types.d.ts' */

/** @typedef {Awaited<ReturnType<typeof liveSnapshot>>} Snapshot */

/**
 * A token count, in thousands from 10 000 up.
 *
 * @param {number} value - The count
 * @returns {string} The count for display
 */
const tokens = value =>
  value >= 10_000 ? `${Math.round(value / 1000)}k` : String(value);

/**
 * One line of token usage and cost.
 *
 * @param {UsageTotals} totals - The usage totals
 * @returns {string} Input, output and cache-read tokens, with the cost when
 * there is one
 */
export const usageLine = totals => {
  const cost = totals.costUsd > 0 ? `, $${totals.costUsd.toFixed(2)}` : '';

  return `${tokens(totals.inputTokens)} in / ${tokens(totals.outputTokens)} out / ${tokens(totals.cacheReadTokens)} cache read${cost}`;
};

/**
 * The latest progress text of each active job.
 *
 * @param {ToolCall['services']} services - The service layer
 * @param {Job[]} active - The active jobs
 * @returns {Promise<Record<string, string>>} Progress text by job id
 */
const latestProgress = async (services, active) => {
  /** @type {Record<string, string>} */
  const progress = {};

  for (const job of active) {
    const event = await services.eventsLog.latest('job.progress', {
      subjectId: job.id,
    });

    if (event && typeof event.data.text === 'string') {
      progress[job.id] = scrubText(event.data.text, Infinity);
    }
  }

  return progress;
};

/**
 * Reads everything a snapshot shows from the store.
 *
 * @param {ToolCall} call - The caller, its context and the services
 * @returns
 * {Promise<{
 * now: number,
 * doctor: ReturnType<typeof doctorSummary> | null,
 * counts: Awaited<ReturnType<ToolCall['services']['jobs']['counts']>>,
 * active: Awaited<ReturnType<ToolCall['services']['queue']['list']>>,
 * queued: Awaited<ReturnType<ToolCall['services']['queue']['list']>>,
 * parked: Awaited<ReturnType<ToolCall['services']['queue']['list']>>,
 * approvals: Approval[],
 * openRequests: number,
 * unacked: Job[],
 * usageToday: UsageTotals,
 * orchestrator: VespiaryEvent | null,
 * usageLimited: UsageLimited | null,
 * usageWindows: ObservedWindow[],
 * cluster: Awaited<ReturnType<typeof clusterView>>,
 * board: Board,
 * progress: Record<string, string>
 * }>}
 * Store data and the observation time used to assemble the snapshot.
 */
const readParts = async ({ services, ctx, auth }) => {
  const projectIds = await readScope(services, auth);
  /** @param {JobState[]} state - States to list
   * @returns {Promise<Job[]>} Jobs visible in the snapshot */
  const listed = async state => {
    const jobs = await services.queue.list({ state, projectIds });
    return projectIds ? withVisibleParents(services, auth, jobs) : jobs;
  };
  const now = ctx.clock.now();
  const counts = await services.jobs.counts({ projectIds });
  const active = await listed([...ACTIVE_STATES]);
  const queued = await listed(['queued']);
  const parked = await listed(['parked']);
  const approvals = await services.approvals.pending(projectIds);
  const openRequests = await services.requests.countOpen({
    personId: requestPosterOf(auth),
    dmReader: dmKnownBy(auth),
  });
  const unacked = await services.jobs.unacked({
    projectIds,
    limit: UNACKED_SHOWN,
  });
  const usageToday = await services.usage.totals({
    projectIds,
    since: startOfUtcDay(now),
  });
  const orchestrator = await services.eventsLog.orchestratorState();
  const windows = await services.usageWindows.ofOrchestrator(
    orchestrator?.data
  );
  const usageLimited = await services.kv.get(
    USAGE_LIMITED_KV.namespace,
    USAGE_LIMITED_KV.key
  );
  const guard = await services.kv.get(KV, 'guard');
  const cluster = await clusterView(ctx);
  const board = await services.board.get();
  const progress = await latestProgress(services, active);

  return {
    now,
    doctor:
      !projectIds && orchestrator?.data.mode === 'tmux'
        ? doctorSummary(guard?.doctor)
        : null,
    counts,
    active,
    queued,
    parked,
    approvals,
    openRequests,
    unacked,
    usageToday,
    orchestrator,
    usageLimited: projectIds ? null : (usageLimited ?? null),
    usageWindows: windows?.windows ?? [],
    cluster,
    board,
    progress,
  };
};

/**
 * The orchestrator's latest state change, as GET /status reports it: state,
 * when, where, and the provider, model and mode it ran with.
 *
 * @param {VespiaryEvent | null} event - The latest `orchestrator.state` event
 * @returns {{ state: string, at: number | null, nodeId: string | null, provider: string | null, model: string | null, mode: string | null }}
 * The summary, `unknown` before the first change
 */
const orchestratorSummary = event => {
  const data = /** @type {Record<string, string | null | undefined>} */ (
    event?.data ?? {}
  );

  return {
    state: data.state ?? 'unknown',
    at: event?.at ?? null,
    nodeId: event?.nodeId ?? null,
    provider: data.provider ?? null,
    model: data.model ?? null,
    mode: data.mode ?? null,
  };
};

/**
 * Everything an orchestrator or a human needs at a glance, read live from
 * the store.
 *
 * @param {ToolCall} call - The caller, its context and the services
 * @returns
 * {Promise<{
 * now: number,
 * node: { id: string, mode: NodeView['role'], leader: boolean },
 * leader: LeaderInfo | null,
 * orchestrator: ReturnType<typeof orchestratorSummary> & {
 * doctor: ReturnType<typeof doctorSummary> | null,
 * usageLimited: UsageLimited | null,
 * usageWindows: ObservedWindow[]
 * },
 * jobs: Awaited<ReturnType<ToolCall['services']['jobs']['counts']>>,
 * running: (ReturnType<typeof jobSummary> & { progress: string | null })[],
 * queueHead: ReturnType<typeof jobSummary>[],
 * parked: ReturnType<typeof jobSummary>[],
 * unacked: Pick<Job, 'id' | 'title' | 'state' | 'finishedAt' | 'pushError' | 'pushSkipped'>[],
 * approvals: Pick<Approval, 'ref' | 'kind' | 'summary' | 'expiresAt'>[],
 * requests: { open: number },
 * usageToday: UsageTotals,
 * nodes: {
 * id: string, name: string, role: NodeView['role'], health: NodeHealth | 'draining',
 * leader: boolean, lastSeenAt: number, capacity: number | null, jobCapacity: JobCapacity,
 * capabilities: ('runners' | 'files' | 'agents')[]
 * }[],
 * board: { updatedAt: number | null, updatedBy: string | null },
 * hidden: string[]
 * }>}
 * The presentation data shared by live status consumers.
 */
export const liveSnapshot = async call => {
  const { ctx } = call;
  const parts = await readParts(call);
  const { orchestrator, cluster, progress } = parts;

  return shownSnapshot(call.auth, {
    now: parts.now,
    node: {
      id: ctx.nodeId,
      mode: ctx.config.cluster.mode,
      leader: ctx.isLeader(),
    },
    leader: cluster.leader,
    orchestrator: {
      ...orchestratorSummary(orchestrator),
      doctor: parts.doctor,
      usageLimited: parts.usageLimited,
      usageWindows: parts.usageWindows,
    },
    jobs: parts.counts,
    running: parts.active.map(job => ({
      ...jobSummary(job),
      progress: progress[job.id] ?? null,
    })),
    queueHead: parts.queued.slice(0, QUEUE_HEAD).map(jobSummary),
    parked: parts.parked.map(jobSummary),
    unacked: parts.unacked.map(job => ({
      id: job.id,
      title: job.title,
      state: job.state,
      finishedAt: job.finishedAt,
      pushError: job.pushError,
      pushSkipped: job.pushSkipped,
    })),
    approvals: parts.approvals.map(approval => ({
      ref: approval.ref,
      kind: approval.kind,
      summary: approval.summary,
      expiresAt: approval.expiresAt,
    })),
    requests: { open: parts.openRequests },
    usageToday: parts.usageToday,
    nodes: cluster.nodes.map(node => ({
      id: node.id,
      name: node.name,
      role: node.role,
      health: node.health,
      leader: node.leader,
      lastSeenAt: node.lastSeenAt,
      capacity: node.capacity,
      jobCapacity: node.jobCapacity,
      capabilities: node.capabilities,
    })),
    board: {
      updatedAt: parts.board.updatedAt,
      updatedBy: parts.board.updatedBy,
    },
    hidden: /** @type {string[]} */ ([]),
  });
};

/**
 * Empties the parts of a snapshot a narrowed token's switches do not read, and
 * names them.
 *
 * @template {{ hidden: string[], [part: string]: any }} T
 * @param {ToolCall['auth']} auth - The caller
 * @param {T} snapshot - All of it
 * @returns {T} What they may read of it
 */
const shownSnapshot = (auth, snapshot) => {
  /** @type {[string, string[], readonly string[], () => unknown][]} */
  const parts = [
    [
      'orchestrator',
      ['orchestrator'],
      ['machines:read'],
      () => ({
        ...orchestratorSummary(null),
        doctor: null,
        usageLimited: null,
        usageWindows: [],
      }),
    ],
    ['nodes', ['nodes'], ['machines:read'], () => []],
    ['leader', ['leader'], ['machines:read'], () => null],
    ['jobs', ['jobs'], ['jobs:read'], () => ({})],
    ['jobs', ['running', 'parked', 'unacked'], ['jobs:read'], () => []],
    ['queue', ['queueHead'], ['jobs:read', 'queue:read'], () => []],
    ['approvals', ['approvals'], ['approvals:read'], () => []],
    ['requests', ['requests'], ['requests:read'], () => ({ open: 0 })],
    [
      'board',
      ['board'],
      WORK_READS,
      () => ({ updatedAt: null, updatedBy: null }),
    ],
  ];
  const withheld = parts.filter(([, , needed]) => !reads(auth, ...needed));

  return {
    ...snapshot,
    ...Object.fromEntries(
      withheld.flatMap(([, fields, , empty]) =>
        fields.map(field => [field, empty()])
      )
    ),
    hidden: [...new Set(withheld.map(([name]) => name))],
  };
};

/**
 * A section of the rendered snapshot, empty when it has no lines.
 *
 * @param {string} heading - The section heading
 * @param {string[]} lines - Its lines
 * @returns {string[]} A blank line, the heading and the lines, or nothing
 */
const section = (heading, lines) =>
  lines.length > 0 ? ['', `## ${heading}`, ...lines] : [];

/**
 * The orchestrator's usage windows on one line, e.g. `session 23% (resets
 * 2026-12-17 15:00 UTC, as of 2m ago)`.
 *
 * @param {Snapshot['orchestrator']['usageWindows']} windows - The windows
 * @param {number} now - The current time
 * @returns {string[]} The line, or none without windows
 */
const windowsLines = (windows, now) => {
  const shown = windows.map(window => {
    const used =
      window.usedPercent === null ? '?' : `${Math.round(window.usedPercent)}%`;
    const reset =
      window.resetsAt !== null && window.resetsAt <= now
        ? 'reset since'
        : `resets ${describeReset(window.resetsAt)}`;

    return `${window.kind} ${used} (${reset}, as of ${ago(window.observedAt, now)})`;
  });

  return shown.length > 0
    ? [`Orchestrator account usage windows: ${shown.join(', ')}`]
    : [];
};

/**
 * The summary lines at the top of the rendered snapshot.
 *
 * @param {Snapshot} snapshot - The snapshot
 * @returns {string[]} The header lines
 */
const headerLines = snapshot => {
  const { now, orchestrator } = snapshot;
  const since = orchestrator.at ? ` (${ago(orchestrator.at, now)})` : '';
  const jobs =
    Object.entries(snapshot.jobs)
      .filter(([, n]) => n > 0)
      .map(([state, n]) => `${n} ${state}`)
      .join(', ') || 'none';

  const limited = orchestrator.usageLimited;
  /** @type {(part: string, text: string) => string[]} */
  const unless = (part, text) => (snapshot.hidden.includes(part) ? [] : [text]);
  const waiting = [
    ...unless('requests', `Open requests: ${snapshot.requests.open}`),
    ...unless('approvals', `pending approvals: ${snapshot.approvals.length}`),
    ...unless(
      'jobs',
      `unacknowledged finished jobs shown: ${snapshot.unacked.length}`
    ),
  ];

  return [
    `# Vespiary live status (${isoTime(now)})`,
    ...unless(
      'orchestrator',
      `Orchestrator: ${orchestrator.state}${since} | leader: ${snapshot.leader ? snapshot.leader.nodeId : 'none'} | this node: ${snapshot.node.id}`
    ),
    ...(limited
      ? [
          `Paused on its usage limit since ${isoTime(limited.since)}; resets ${describeReset(limited.resetsAt)}: ${limited.text}`,
        ]
      : []),
    ...(orchestrator.doctor ? [`Doctor: ${orchestrator.doctor.phase}`] : []),
    ...windowsLines(orchestrator.usageWindows, now),
    ...unless('jobs', `Jobs: ${jobs}`),
    ...(waiting.length > 0 ? [waiting.join(' | ')] : []),
    `Tokens today: ${usageLine(snapshot.usageToday)}`,
    ...(snapshot.hidden.length > 0
      ? [`Not shown to this token: ${snapshot.hidden.join(', ')}`]
      : []),
  ];
};

/**
 * A snapshot as markdown.
 *
 * @param {Snapshot} snapshot - The snapshot
 * @param {Map<string, string>} names - Project names by id
 * @returns {string} The markdown
 */
export const renderSnapshot = (snapshot, names) => {
  const { now } = snapshot;
  /** @type {(job: Omit<Job, 'prompt'>) => string} */
  const line = job => jobLine(job, names);

  return [
    ...headerLines(snapshot),
    ...section(
      'Running',
      snapshot.running.flatMap(job =>
        job.progress
          ? [line(job), `  progress: ${clip(job.progress, 200)}`]
          : [line(job)]
      )
    ),
    ...section(
      `Queue (next ${snapshot.queueHead.length})`,
      snapshot.queueHead.map(line)
    ),
    ...section(
      'Parked',
      snapshot.parked.map(
        job =>
          `${line(job)}${job.error ? `: ${gateFailureSummary(job) ?? clip(job.error, 160, { where: WHOLE_JOB })}` : ''}`
      )
    ),
    ...section(
      'Finished, not acknowledged (ack_jobs)',
      snapshot.unacked.map(
        job => `- ${job.id} [${job.state}] ${clip(job.title, 120)}`
      )
    ),
    ...section(
      'Pending approvals',
      snapshot.approvals.map(
        approval =>
          `- ${approval.ref} (${quoteData(approval.kind)}): ${clip(approval.summary, 200, { where: 'approvals_pending shows more', wrap: quoteData })}`
      )
    ),
    ...(snapshot.hidden.includes('nodes') ? [] : ['', '## Nodes']),
    ...snapshot.nodes.map(
      node =>
        `- ${node.name} (${node.id}, ${node.role}${node.leader ? ', leader' : ''}): ${node.health}, seen ${ago(node.lastSeenAt, now)}`
    ),
  ].join('\n');
};
