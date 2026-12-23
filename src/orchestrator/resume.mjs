import { agoInWords } from '#core/time.mjs';
import { ACTIVE_STATES, FINISHED_STATES } from '#services/constants.mjs';

import {
  MAX_ITEMS,
  PROVIDER_MOVED,
  RECENT_TYPES,
  RESUME_EVENT_LIMIT,
  RESUME_JOB_LIMIT,
  RESUME_MEMORY,
  RESUME_NEXT_STEPS,
  RESUME_SECURITY_NOTE,
} from './constants.mjs';
import { validRef, wakeId } from './messages.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */
/**
 * @import {
 *   Approval,
 *   Job,
 * } from '#services/types.d.ts'
 */
/** @import { PendingWork, ResumeOptions } from './types.d.ts' */

/**
 * An indented list of the first items, saying how many more there are.
 *
 * @template T
 * @param {T[]} items - The items
 * @param {(item: T) => string} render - One item's line
 * @returns {string} The list, or `(none)`
 */
const list = (items, render) => {
  if (items.length === 0) {
    return '  (none)';
  }

  const lines = items.slice(0, MAX_ITEMS).map(item => `  - ${render(item)}`);

  if (items.length > MAX_ITEMS) {
    lines.push(`  - ... and ${items.length - MAX_ITEMS} more`);
  }

  return lines.join('\n');
};

/** @param {string} id - A node identifier */
const validNode = id => /^n_[a-z0-9]{1,62}$/u.test(id);

/** @param {string} reason - Start reasons may contain actor or guard text. */
const startReason = reason => {
  if (
    [
      'the Vespiary daemon started',
      'its session ended (exit or crash)',
      'its previous session could not be resumed',
      PROVIDER_MOVED,
    ].includes(reason) ||
    /^of a leader failover from node n_[a-z0-9]{1,62}$/u.test(reason)
  ) {
    return reason;
  }
  return 'a session start was requested';
};

/**
 * The open requests section.
 *
 * @param {PendingWork['requests']} requests - The open requests
 * @returns {string} The section
 */
const requestsSection = requests => {
  const lines = list(requests, request => {
    const age = agoInWords(request.ageMs ?? 0);

    return `${wakeId(request.id)} (${age}), see list_requests`;
  });

  return `Open requests (${requests.length}):\n${lines}`;
};

/**
 * The queue section: counts, the running jobs and the next queued ones.
 *
 * @param {Record<string, number>} counts - Jobs per state
 * @param {Job[]} running - The running jobs
 * @param {Job[]} queued - The queued jobs, in order
 * @returns {string} The section
 */
const queueSection = (counts, running, queued) => {
  const total = `${counts.running + counts.leased} running, ${counts.queued} queued, ${counts.parked} parked`;
  const runningLines = list(running, job => wakeId(job.id));
  const queuedLines = list(queued, job => wakeId(job.id));

  return `Queue: ${total}.\n  Running:\n${runningLines}\n  Next queued:\n${queuedLines}`;
};

/**
 * The section of finished jobs the orchestrator has not acknowledged.
 *
 * @param {Job[]} unacked - The jobs
 * @returns {string} The section
 */
const unackedSection = unacked => {
  const lines = list(unacked, job => {
    const state =
      FINISHED_STATES.find(value => value === job.state) ?? 'finished';
    const failure = job.pushError ? ' (branch not pushed)' : '';
    const push = job.pushSkipped
      ? ' (branch not pushed: this project keeps branches local)'
      : failure;

    return `${wakeId(job.id)} ${state}${push}`;
  });

  return `Finished jobs not acknowledged (${unacked.length}):\n${lines}`;
};

/**
 * The pending approvals section.
 *
 * @param {Approval[]} approvals - The pending approvals
 * @returns {string} The section
 */
const approvalsSection = approvals => {
  const lines = list(approvals, approval =>
    validRef(approval.ref) ? approval.ref : '(unknown ref)'
  );

  return `Pending approvals (${approvals.length}):\n${lines}`;
};

/**
 * The events without leadership repeats: a node that restarts steps down
 * cleanly and takes the lead back, which older releases recorded each time,
 * so a `leader.changed` that leaves the same node leading says nothing.
 *
 * @param {VespiaryEvent[]} recent - The events, newest first
 * @returns {VespiaryEvent[]} The events that say something, newest first
 */
const withoutLeaderRepeats = recent => {
  /** @type {unknown} */
  let leading;
  const kept = recent.toReversed().filter(event => {
    if (event.type !== 'leader.changed') {
      return true;
    }

    const { nodeId, leader, reason } = event.data;
    if (leader === true) {
      const repeat = nodeId === leading;
      leading = nodeId;

      return !repeat;
    }

    const other = leading !== undefined && nodeId !== leading;
    if (other || reason === 'stopping') {
      return false;
    }

    leading = null;

    return true;
  });

  return kept.toReversed();
};

/**
 * The recent events section.
 *
 * @param {VespiaryEvent[]} recent - The events, newest first
 * @param {number} now - The current time
 * @returns {string} The section
 */
const eventsSection = (recent, now) => {
  const lines = list(
    recent.filter(event => RECENT_TYPES.includes(event.type)),
    event => {
      const id = event.subjectId;
      const subject = id && validNode(id) ? ` ${id}` : '';

      return `${agoInWords(now - event.at)} ${event.type}${subject}`;
    }
  );

  return `Recent events:\n${lines}`;
};

/** @param {ResumeOptions['services']} services - Queue source
 * @param {number} now - Snapshot time
 * @param {PendingWork['requests']} [requests] - Queue assigned to this session
 */
const resumeRequests = async (services, now, requests) => {
  if (requests) {
    return requests;
  }
  const open = await services.requests.unanswered(0);
  return open.map(row => ({
    id: row.id,
    title: row.title,
    ageMs: now - row.updatedAt,
  }));
};

/**
 * The first message of a (re)started orchestrator. On failover the new node
 * has no transcript of the old one, so the state it needs is rebuilt from
 * the database: open requests, the queue,
 * unacknowledged results, pending approvals and recent events.
 *
 * @param {ResumeOptions} options - Why it started, and where the state comes
 * from
 * @returns {Promise<string>} The prompt
 */
export const buildResumePrompt = async ({
  services,
  now,
  reason,
  nodeId,
  continued,
  requests,
}) => {
  const node = validNode(nodeId) ? nodeId : '(unknown node)';
  const waiting = await resumeRequests(services, now, requests);
  const running = await services.jobs.list({
    state: [...ACTIVE_STATES],
    limit: RESUME_JOB_LIMIT,
  });
  const queued = await services.queue.list({ state: 'queued' });
  const unacked = await services.jobs.unacked({ limit: RESUME_JOB_LIMIT });
  const approvals = await services.approvals.pending();
  const counts = await services.jobs.counts();
  const recent = await services.eventsLog.recent({
    limit: RESUME_EVENT_LIMIT,
    types: RECENT_TYPES,
  });
  const memory = continued ? RESUME_MEMORY.continued : RESUME_MEMORY.fresh;

  return [
    `AUTOMATIC RESUME: Vespiary (re)started this orchestrator session on node ${node} because ${startReason(reason)}. Jobs run as separate processes and survive restarts; nothing on disk is lost. ${memory}`,
    'Read your published board with get_status.',
    requestsSection(waiting),
    queueSection(counts, running, queued),
    unackedSection(unacked),
    approvalsSection(approvals),
    eventsSection(withoutLeaderRepeats(recent), now),
    RESUME_NEXT_STEPS,
    RESUME_SECURITY_NOTE,
  ].join('\n\n');
};

/**
 * @param {import('./runtime.mjs').OrchestratorRuntime} runtime - Active session
 * @param {Pick<ResumeOptions,'reason'|'continued'|'requests'>} options - Why and what to resume
 */
export const resumePromptFor = ({ services, clock, nodeId }, options) =>
  buildResumePrompt({ services, now: clock.now(), nodeId, ...options });
