import { MAIN_ORCHESTRATOR } from '#config/sections/agents.mjs';
import { hasErrorCode } from '#core/errors.mjs';
import { cutText, truncate } from '#core/text.mjs';
import { orchestratorOf } from '#services/events-log.mjs';
import { publicEventData } from '#services/logs/redaction.mjs';
import { PUSH_CAUSES } from '#web/lib/push-outcome.mjs';

import { DETAIL_CHARS, PROGRESS_CHARS, TITLE_CHARS } from './constants.mjs';
import { shortId } from './format.mjs';
import { gateFailureInChat } from './gate-failure.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { PushCause } from '#web/lib/push-outcome.mjs' */

/** @typedef {[level: number, line: string]} ProgressLine */
/** @typedef {Record<string, any>} EventData */

/**
 * A job or request id as chat shows it.
 *
 * @param {string} id - Full id
 * @returns {string} Its short form as a code span
 */
export const short = id => `\`${shortId(id)}\``;

/**
 * An optional detail appended to a line.
 *
 * @param {unknown} value - The detail, if any
 * @returns {string} ": detail", cut short, or nothing
 */
const suffix = value =>
  value ? `: ${cutText(String(value), DETAIL_CHARS)}` : '';

/**
 * A node's capabilities as chat shows them.
 *
 * @param {unknown} value - The capability list from the event
 * @returns {string} e.g. `agents, files`, or `nothing` for an empty set
 */
const capabilityText = value =>
  Array.isArray(value) && value.length > 0 ? value.join(', ') : 'nothing';

/**
 * A job that ended well. One whose work stayed on its node is not delivered,
 * so its line warns instead of ticking it off.
 *
 * @param {EventData} data - Event data
 * @param {string} job - The job's short id and title
 * @returns {string} The line
 */
const doneLine = (data, job) => {
  if (data.pushSkipped === 'project-disabled') {
    return `\u2705 Done ${job} (branch not pushed: this project keeps branches local)`;
  }
  if (!data.branchNotPushed) {
    return `\u2705 Done ${job}`;
  }
  const cause = PUSH_CAUSES[/** @type {PushCause} */ (data.pushCause)];
  const where =
    typeof data.savedOn === 'string'
      ? `. Work saved on node ${truncate(data.savedOn, TITLE_CHARS)}`
      : '';
  return `\u26A0\uFE0F Done ${job}, branch not pushed${cause ? `: ${cause}` : ''}${where}`;
};

/**
 * The line for a job event.
 *
 * @param {string} type - Event type
 * @param {EventData} data - Event data
 * @param {string} job - The job's short id and title
 * @param {string|null} gate - Check failure with a route to the output
 * @returns {ProgressLine | null} The line, or null for an event that has none
 */
const jobLine = (type, data, job, gate) => {
  switch (type) {
    case 'job.queued':
      return [2, `\u2795 Queued ${job}`];
    case 'job.started':
      return [2, `\u25B6\uFE0F Started ${job}`];
    case 'job.progress':
      return [
        2,
        `\u{1F4AC} ${typeof data.jobId === 'string' ? short(data.jobId) : ''}: ${cutText(String(data.text ?? ''), PROGRESS_CHARS)}`,
      ];
    case 'job.succeeded':
      return [1, doneLine(data, job)];
    case 'job.failed':
      return [
        1,
        `\u274C Failed ${job}${gate ? `: ${gate}` : suffix(data.error)}`,
      ];
    case 'job.requeued':
      return [
        2,
        `\u{1F501} Back in the queue (${String(data.reason ?? 'retry')}) ${job}`,
      ];
    case 'job.parked':
      return data.reason === 'held'
        ? [2, `\u23F8\uFE0F Held ${job}`]
        : [
            0,
            `\u23F8\uFE0F Parked after its last attempt, needs a human: ${job}`,
          ];
    case 'job.cancelled':
      return [2, `\u{1F6D1} Cancelled ${job}`];
    default:
      return null;
  }
};

/**
 * How a progress line names an orchestrator: plainly for `main`, by id for
 * the others.
 *
 * @param {unknown} id - The event's orchestrator id, missing on old events
 * @returns {string} The name
 */
const orchestratorName = id =>
  typeof id === 'string' && id !== MAIN_ORCHESTRATOR
    ? `Orchestrator ${id}`
    : 'Orchestrator';

/**
 * The line for a queue, orchestrator or node event (orchestrator state changes
 * aside).
 *
 * @param {string} type - Event type
 * @param {EventData} data - Event data
 * @returns {ProgressLine | null} The line, or null for an event that has none
 */
const clusterLine = (type, data) => {
  switch (type) {
    case 'queue.cleared':
      return [1, `\u{1F9F9} Queue cleared: ${Number(data.count ?? 0)} job(s)`];
    case 'orchestrator.restarted':
      return [
        1,
        `\u{1F504} ${orchestratorName(data.orchestratorId)} restarted`,
      ];
    case 'orchestrator.nudged':
      return [2, `\u{1F449} ${orchestratorName(data.orchestratorId)} nudged`];
    case 'orchestrator.handoff':
      return [
        2,
        `\u{1F91D} ${String(data.kind ?? 'claim')} ${short(String(data.id ?? ''))} handed from ${String(data.from)} to ${String(data.to)}`,
      ];
    case 'node.joined':
      return [
        2,
        `\u{1F5A5}\uFE0F Node ${String(data.name ?? data.nodeId)} joined`,
      ];
    case 'node.left':
      return [
        1,
        `\u{1F5A5}\uFE0F Node ${String(data.name ?? data.nodeId)} left`,
      ];
    case 'node.draining':
      return [
        1,
        `\u{1F5A5}\uFE0F Node ${String(data.nodeId)} ${data.draining ? 'draining' : 'back in service'}`,
      ];
    case 'node.capabilities':
      return [
        1,
        `\u{1F5A5}\uFE0F Node ${String(data.nodeId)} now does: ${capabilityText(data.capabilities)}`,
      ];
    default:
      return null;
  }
};

/**
 * Orchestrator states and the least verbose progress level that hears about
 * them.
 */
const ORCHESTRATOR_STATE_LEVELS = Object.freeze({
  stale: 0,
  failed: 0,
  stopped: 1,
});

/**
 * A job's title for a progress line, when the job still exists.
 *
 * @param {Services} services - Jobs access
 * @param {string} id - Job id
 * @returns {Promise<string>} The title, cut short, or '' when the job is gone
 */
const jobTitle = async (services, id) => {
  try {
    const job = await services.jobs.get(id);

    return truncate(job.title, TITLE_CHARS);
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return '';
    }

    throw error;
  }
};

/**
 * Names the job an event is about: its short id and title.
 *
 * @param {Services} services - Jobs access
 * @param {VespiaryEvent} event - A `job.*` event
 * @returns {Promise<string>} "`abc123` Title", or '' when the event names no
 * job
 */
const jobLabel = async (services, event) => {
  const data = /** @type {EventData} */ (publicEventData(event.data));
  const jobId = typeof data.jobId === 'string' ? data.jobId : null;

  if (
    !jobId ||
    !event.type.startsWith('job.') ||
    event.type === 'job.progress'
  ) {
    return '';
  }

  const given =
    typeof data.title === 'string' ? truncate(data.title, TITLE_CHARS) : '';

  if (given) {
    return `${short(jobId)} ${given}`.trim();
  }

  const title = await jobTitle(services, jobId);

  return `${short(jobId)} ${title}`.trim();
};

/**
 * Creates the progress line writer. It remembers each orchestrator's last
 * state, so a repeated state is not reported twice and one orchestrator's
 * change does not hide or repeat another's.
 *
 * @param {Services} services - Jobs access, for titles
 * @returns {(event: VespiaryEvent) => Promise<ProgressLine | null>} Turns an
 * event into a line, or null for none
 */
export const createLineWriter = services => {
  /** @type {Map<string, string>} */
  const lastStates = new Map();

  /**
   * The line for an orchestrator state change, unless the state is the same as
   * that orchestrator's last time. Lines about any but `main` name it.
   *
   * @param {VespiaryEvent} event - An `orchestrator.state` event
   * @returns {ProgressLine | null} The line, or null for a repeat
   */
  const orchestratorState = event => {
    const data = /** @type {EventData} */ (publicEventData(event.data));
    const state = String(data.state ?? 'unknown');
    const id = orchestratorOf(event);

    if (lastStates.get(id) === state) {
      return null;
    }

    lastStates.set(id, state);

    const level = Object.hasOwn(ORCHESTRATOR_STATE_LEVELS, state)
      ? ORCHESTRATOR_STATE_LEVELS[
          /** @type {keyof typeof ORCHESTRATOR_STATE_LEVELS} */ (state)
        ]
      : 2;
    return [
      level,
      `\u{1F9E0} ${orchestratorName(id)} ${state}${suffix(data.detail)}`,
    ];
  };

  return async event => {
    const data = /** @type {EventData} */ (publicEventData(event.data));

    if (event.type === 'orchestrator.state') {
      return orchestratorState(event);
    }

    if (!event.type.startsWith('job.')) {
      return clusterLine(event.type, data);
    }

    const job = await jobLabel(services, event);

    let gate = null;
    if (event.type === 'job.failed') {
      gate = await gateFailureInChat(
        services,
        data,
        String(data.jobId ?? event.subjectId)
      );
    }
    return jobLine(event.type, data, job, gate);
  };
};
