import { agoInWords } from '#core/time.mjs';
import { ACTIVE_STATES } from '#services/constants.mjs';

import {
  BOARD_CHARS,
  MAX_ITEMS,
  RECENT_TYPES,
  RESUME_CUTS,
  RESUME_EVENT_LIMIT,
  RESUME_JOB_LIMIT,
  RESUME_MEMORY,
  RESUME_NEXT_STEPS,
  RESUME_SECURITY_NOTE,
} from './constants.mjs';
import { typeableLine } from './pane.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */
/**
 * @import {
 *   Approval,
 *   Board,
 *   HumanRequest,
 *   Job,
 * } from '#services/types.d.ts'
 */
/** @import { ResumeOptions } from './types.d.ts' */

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

/**
 * The board section: when it was published, and its text cut when long.
 *
 * @param {Board} board - The board the orchestrator published
 * @param {number} now - The current time
 * @returns {string} The section
 */
const boardSection = (board, now) => {
  const age = board.updatedAt ? `, ${agoInWords(now - board.updatedAt)}` : '';
  const trimmed = board.text.trim();
  const cut = board.text.length > BOARD_CHARS ? '\n  ...(truncated)' : '';
  const text = trimmed ? `${trimmed.slice(0, BOARD_CHARS)}${cut}` : '(empty)';

  return `Your board (set_status${age}):\n${text}`;
};

/**
 * The open requests section.
 *
 * @param {HumanRequest[]} requests - The open requests
 * @param {number} now - The current time
 * @returns {string} The section
 */
const requestsSection = (requests, now) => {
  const lines = list(requests, request => {
    const answered = request.replies?.length ? ', answered' : '';
    const age = agoInWords(now - request.createdAt);
    const title = typeableLine(request.title, RESUME_CUTS.request);

    return `${request.id} from ${request.fromLabel}${answered} (${age}): ${title}`;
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
  const runningLines = list(
    running,
    job => `${job.id} ${typeableLine(job.title, RESUME_CUTS.job)}`
  );
  const queuedLines = list(
    queued,
    job =>
      `${job.id} p${job.priority} ${typeableLine(job.title, RESUME_CUTS.job)}`
  );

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
    const outcome = job.resultSummary ?? job.error ?? job.title;
    const failure = job.pushError ? ' (branch not pushed)' : '';
    const push = job.pushSkipped
      ? ' (branch not pushed: this project keeps branches local)'
      : failure;

    return `${job.id} ${job.state}${push}: ${typeableLine(outcome, RESUME_CUTS.result)}`;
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
  const lines = list(
    approvals,
    approval =>
      `${approval.ref} ${typeableLine(approval.summary, RESUME_CUTS.approval)}`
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
export const withoutLeaderRepeats = recent => {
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
  const lines = list(recent, event => {
    const subject = event.subjectId ? ` ${event.subjectId}` : '';

    return `${agoInWords(now - event.at)} ${event.type}${subject}`;
  });

  return `Recent events:\n${lines}`;
};

/**
 * The first message of a (re)started orchestrator. On failover the new node
 * has no transcript of the old one, so the state it needs is rebuilt from
 * the database: the board it published, open requests, the queue,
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
  nodeName,
  continued,
}) => {
  const board = await services.board.get();
  const requests = await services.requests.listOpen();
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
    `AUTOMATIC RESUME: Vespiary (re)started this orchestrator session on node ${nodeName} because ${reason}. Jobs run as separate processes and survive restarts; nothing on disk is lost. ${memory}`,
    boardSection(board, now),
    requestsSection(requests, now),
    queueSection(counts, running, queued),
    unackedSection(unacked),
    approvalsSection(approvals),
    eventsSection(withoutLeaderRepeats(recent), now),
    RESUME_NEXT_STEPS,
    RESUME_SECURITY_NOTE,
  ].join('\n\n');
};
