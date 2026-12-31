import { MAIN_ORCHESTRATOR } from '#config/sections/agents.mjs';
import { hasErrorCode } from '#core/errors.mjs';
import { orchestratorOf } from '#services/events-log.mjs';
import { publicEventData } from '#services/logs/redaction.mjs';
import { PUSH_CAUSES } from '#web/lib/push-outcome.mjs';

import { lineExcerpt } from './approval-text.mjs';
import { DETAIL_CHARS, PROGRESS_CHARS, TITLE_CHARS } from './constants.mjs';
import { shortId } from './format.mjs';
import { gateFailureInChat } from './gate-failure.mjs';
import { STATES, todo } from './style.mjs';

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
 * Text somebody else may have had a part in, such as a title, an error or a
 * node's name, as a line quotes it.
 *
 * @param {unknown} value - The text, if any
 * @param {number} limit - The most characters of it
 * @returns {string} The code span, or nothing
 */
const quoted = (value, limit) =>
  value ? lineExcerpt(String(value), limit) : '';

/**
 * An optional detail appended to a line.
 *
 * @param {unknown} value - The detail, if any
 * @returns {string} ": detail", quoted, or nothing
 */
const suffix = value => (value ? `: ${quoted(value, DETAIL_CHARS)}` : '');

/**
 * A node's capabilities as chat shows them.
 *
 * @param {unknown} value - The capability list from the event
 * @returns {string} e.g. `agents, files`, or `nothing` for an empty set
 */
const capabilityText = value =>
  Array.isArray(value) && value.length > 0 ? value.join(', ') : 'nothing';

/**
 * A state and what it is about: "Done: job `abc123` Title".
 *
 * @param {string} state - State wording
 * @param {string} job - The job's short id and title
 * @returns {string} The line
 */
const about = (state, job) => `${state}: job ${job}`;

/**
 * A job that ended well. One whose work stayed on its node is not delivered,
 * so its line says so.
 *
 * @param {EventData} data - Event data
 * @param {string} job - The job's short id and title
 * @returns {string} The line
 */
const doneLine = (data, job) => {
  if (data.pushSkipped === 'project-disabled') {
    return `${about(STATES.succeeded, job)} (branch not pushed: this project keeps branches local)`;
  }
  if (!data.branchNotPushed) {
    return about(STATES.succeeded, job);
  }
  const cause = PUSH_CAUSES[/** @type {PushCause} */ (data.pushCause)];
  const where =
    typeof data.savedOn === 'string'
      ? `. Work saved on node ${quoted(data.savedOn, TITLE_CHARS)}`
      : '';
  return `${about(`${STATES.succeeded}, branch not pushed`, job)}${cause ? `: ${cause}` : ''}${where}`;
};

/**
 * A parked job, worded by why it was parked. One that waits for an approval has
 * no line: the approval asks for itself.
 *
 * @param {EventData} data - Event data
 * @param {string} job - The job's short id and title
 * @returns {ProgressLine | null} The line
 */
const parkedLine = ({ reason, error }, job) => {
  /**
   * @param {string} state - State wording
   * @param {string} detail - What follows the job
   * @param {string} action - What a person can do
   * @returns {ProgressLine} A line every preset but the default one sends
   */
  const asks = (state, detail, action) => [
    0,
    `${about(state, job)}${detail}\n${todo(action)}`,
  ];

  if (reason === 'approval') {
    return null;
  }
  if (reason === 'held') {
    return [2, about(STATES.held, job)];
  }
  if (reason === 'attempts') {
    return asks(
      `${STATES.parked} after its last attempt`,
      '',
      'retry or cancel it.'
    );
  }
  if (reason === 'target') {
    return asks(
      `${STATES.parked}, it cannot run as set up`,
      suffix(error),
      'fix that and retry it, or cancel it.'
    );
  }
  // A dependency is named in a sentence of the scheduler's.
  const sentence = String(reason ?? '');
  const named = sentence.replaceAll(/\bj_[a-z0-9]{22}\b/g, shortId);

  return named === sentence
    ? asks(STATES.parked, '', 'retry or cancel it.')
    : asks(
        STATES.parked,
        suffix(named),
        'retry the job it names, or cancel this one.'
      );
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
      return [2, about(STATES.queued, job)];
    case 'job.started':
      return [2, about(STATES.started, job)];
    case 'job.progress':
      return [
        2,
        `Job ${typeof data.jobId === 'string' ? short(data.jobId) : ''}: ${quoted(data.text, PROGRESS_CHARS)}`,
      ];
    case 'job.succeeded':
      return [1, doneLine(data, job)];
    case 'job.failed':
      return [
        1,
        `${about(STATES.failed, job)}${gate ? `: ${gate}` : suffix(data.error)}`,
      ];
    case 'job.requeued':
      return [
        2,
        `${about(STATES.requeued, job)} (${quoted(data.reason, DETAIL_CHARS) || 'retry'})`,
      ];
    case 'job.parked':
      return parkedLine(data, job);
    case 'job.cancelled':
      return [2, about(STATES.cancelled, job)];
    default:
      return null;
  }
};

/** What a group hears of an event: its state, never a title or a detail. */
const GROUP_WORDS = Object.freeze({
  'job.queued': STATES.queued,
  'job.started': STATES.started,
  'job.progress': 'Progress',
  'job.succeeded': STATES.succeeded,
  'job.failed': STATES.failed,
  'job.requeued': STATES.requeued,
  'job.parked': STATES.parked,
  'job.cancelled': STATES.cancelled,
  'queue.cleared': 'Queue cleared',
  'orchestrator.state': 'Orchestrator state changed',
  'orchestrator.restarted': 'Orchestrator restarted',
  'orchestrator.nudged': 'Orchestrator nudged',
  'orchestrator.handoff': 'Orchestrator handoff',
  'node.joined': 'Node joined',
  'node.left': 'Node left',
  'node.draining': 'Node drain changed',
  'node.capabilities': 'Node capabilities changed',
});

/**
 * @param {VespiaryEvent} event - Job or system event
 * @returns {string} Its line for a group
 */
export const groupLine = ({ type, data }) => {
  const word =
    type === 'job.parked' && data.reason === 'held'
      ? STATES.held
      : (GROUP_WORDS[/** @type {keyof typeof GROUP_WORDS} */ (type)] ?? type);
  const id = data.jobId;

  return typeof id === 'string' && /^j_[a-z0-9]{20,30}$/i.test(id)
    ? `${word}: job ${short(id)}`
    : word;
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
 * @param {unknown} count - How many
 * @returns {string} "1 job" or "3 jobs"
 */
const jobCount = count =>
  `${Number(count ?? 0)} ${count === 1 ? 'job' : 'jobs'}`;

/**
 * The line for a queue, orchestrator or node event (orchestrator state changes
 * aside).
 *
 * @param {string} type - Event type
 * @param {EventData} data - Event data
 * @returns {ProgressLine | null} The line, or null for an event that has none
 */
const clusterLine = (type, data) => {
  const node = quoted(data.name, TITLE_CHARS);

  switch (type) {
    case 'queue.cleared':
      return [1, `Queue cleared: ${jobCount(data.count)}`];
    case 'orchestrator.restarted':
      return [1, `${orchestratorName(data.orchestratorId)} restarted`];
    case 'orchestrator.nudged':
      return [2, `${orchestratorName(data.orchestratorId)} nudged`];
    case 'orchestrator.handoff':
      return [
        2,
        `Handed over: ${String(data.kind ?? 'claim')} ${short(String(data.id ?? ''))} from ${String(data.from)} to ${String(data.to)}`,
      ];
    case 'node.joined':
      return [2, `Node ${node} joined`];
    case 'node.left':
      return [1, `Node ${node} left`];
    case 'node.draining':
      return [
        1,
        `Node ${node} ${data.draining ? 'draining' : 'back in service'}`,
      ];
    case 'node.capabilities':
      return [1, `Node ${node} now does: ${capabilityText(data.capabilities)}`];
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
 * A job's title, when the job still exists.
 *
 * @param {Services} services - Jobs access
 * @param {string} id - Job id
 * @returns {Promise<string>} The title as written, or '' when the job is gone
 */
export const jobTitle = async (services, id) => {
  try {
    const job = await services.jobs.get(id);

    return job.title;
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return '';
    }

    throw error;
  }
};

/**
 * A node's name, for the events that carry only its id.
 *
 * @param {Services} services - Nodes access
 * @param {string} type - Event type
 * @param {EventData} data - Event data
 * @returns {Promise<EventData>} It with the name, or the id of a node that is gone
 */
const withNodeName = async (services, type, data) => {
  if (!type.startsWith('node.') || data.name) {
    return data;
  }
  const nodes = await services.nodes.list();
  const node = nodes.find(({ id }) => id === data.nodeId);
  return { ...data, name: node?.name ?? data.nodeId };
};

/**
 * Names the job an event is about: its short id and title.
 *
 * @param {Services} services - Jobs access
 * @param {VespiaryEvent} event - A `job.*` event
 * @returns {Promise<string>} "`abc123` `Title`", or '' when the event names no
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

  let title = typeof data.title === 'string' ? data.title : '';

  if (!title) {
    title = await jobTitle(services, jobId);
  }

  return `${short(jobId)} ${quoted(title, TITLE_CHARS)}`.trim();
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
    return [level, `${orchestratorName(id)} ${state}${suffix(data.detail)}`];
  };

  return async event => {
    const data = /** @type {EventData} */ (publicEventData(event.data));

    if (event.type === 'orchestrator.state') {
      return orchestratorState(event);
    }

    if (!event.type.startsWith('job.')) {
      const named = await withNodeName(services, event.type, data);
      return clusterLine(event.type, named);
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
