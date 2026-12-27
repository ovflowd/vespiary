import { recipientsFor } from '#access/index.mjs';
import { trimOldest } from '#core/collections.mjs';
import { cutText, truncate } from '#core/text.mjs';
import { publicEventData } from '#services/logs/redaction.mjs';
import { alertProject, classify } from '#services/notification-posts.mjs';
import { senderById } from '#web/lib/actors.mjs';

import { announceApproval, announceOutcome } from './approval-notices.mjs';
import {
  ALERT_CHARS,
  ALERT_LEVELS,
  ANNOUNCED_KEPT,
  CHAT_WAIT_MS,
  DEFAULT_INTERVALS,
  PROGRESS_EVENT_PATTERNS,
  PROGRESS_LEVELS,
  REQUEST_TITLE_CHARS,
  REQUEST_WAIT_MS,
  UNANSWERED_CHECK_MS,
  UNANSWERED_GAP_MS,
  UNANSWERED_SHOWN,
} from './constants.mjs';
import { enqueueInternal } from './outbox.mjs';
import { createLineWriter, short } from './progress-lines.mjs';
import { createLane } from './task-runners.mjs';

/** @import { EventBus } from '#core/events.mjs' */
/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { HumanRequest } from '#services/types.d.ts' */
/** @import { ProgressLine } from './progress-lines.mjs' */
/** @import { HubDeps } from './types.d.ts' */

/**
 * @typedef {object} ReporterDeps
 * @property {EventBus} events - Bus the reporter listens to
 * @property {number} [batchMs] - How often progress lines go out
 */

/**
 * @typedef {object} ReporterState
 * @property {(event: VespiaryEvent) => Promise<ProgressLine | null>} describe
 * - Turns an event into a progress line
 * @property {string[]} lines - Progress lines waiting for the next batch
 * @property {string[]} groupLines - Event summaries without free-form content
 * @property {number} skipped - Lines the rate limit held back since the last
 * batch that went out
 * @property {Set<string>} announced - Requests already reported as waiting
 * @property {number} lastUnansweredAt - When the last reminder went out
 */

/**
 * @typedef {object} ProgressReporter
 * @property {() => void} start - Subscribes and starts the timers
 * @property {() => Promise<void>} stop - Unsubscribes, stops the timers and
 * waits for pending work
 * @property {() => Promise<void>} flush - Sends the batched lines now
 * @property {() => Promise<void>} checkUnanswered - Runs the waiting-requests
 * check now
 * @property {() => Promise<void>} idle - Resolves once every event received so
 * far has been handled
 */

/**
 * The current progress level as a number.
 *
 * @param {HubDeps} deps - Hub with the settings
 * @returns {number} 0 quiet, 1 normal, 2 verbose
 */
const levelOf = ({ hub }) =>
  PROGRESS_LEVELS[hub.messagingSettings().progress.level];

/**
 * The chat text of an alert: its title with the subject, unless the producer
 * wrote a broadcast text of its own.
 *
 * @param {Record<string, any>} data - The alert event's public data
 * @returns {string} The text, clipped for chat
 */
const alertText = data =>
  cutText(
    String(
      data.alertTitle &&
        data.kind !== 'security' &&
        !(data.broadcast && data.text)
        ? [data.subjectTitle, data.alertTitle].filter(Boolean).join(' · ')
        : (data.text ?? data.kind ?? 'alert')
    ),
    ALERT_CHARS
  );

/**
 * Queues an alert for the channels when the progress level wants it, or
 * always when it is for everyone; the most severe ones mention the owners.
 *
 * @param {HubDeps} deps - Services, hub and clock
 * @param {VespiaryEvent} event - The `alert` event
 * @returns {Promise<void>}
 */
const onAlert = async (deps, event) => {
  const data = /** @type {Record<string, any>} */ (publicEventData(event.data));
  if (data.notifyChat === false) {
    return;
  }
  const name = String(data.level ?? 'warn');
  const alertLevel = Object.hasOwn(ALERT_LEVELS, name)
    ? ALERT_LEVELS[/** @type {keyof typeof ALERT_LEVELS} */ (name)]
    : 1;

  if (alertLevel > levelOf(deps) && data.broadcast !== true) {
    return;
  }

  const project = await alertProject(deps.services, event);
  const kind = classify(
    String(data.kind ?? 'Alert'),
    String(data.text ?? ''),
    name
  );
  await enqueueInternal(
    deps.services,
    {
      kind: 'alert',
      alertEventId: event.id,
      groupText: `${['Critical', 'Warning', 'Info'][alertLevel]} (${kind}). Open Notifications for details.`,
      text: alertText(data),
      title: data.kind ? `Alert: ${String(data.kind)}` : null,
      to: alertLevel === 0 && !project ? ['role:owner'] : [],
      ownerOnly: !project,
      projectId: project?.id,
      requiredPermission: project ? `notifications.receive:${kind}` : undefined,
    },
    deps.clock.now()
  );
};

/**
 * Routes one bus event: approvals and alerts go out on their own, the rest
 * joins the next progress batch.
 *
 * @param {HubDeps} deps - Hub dependencies
 * @param {ReporterState} state - Reporter state
 * @param {VespiaryEvent} event - The event
 * @returns {Promise<void>}
 */
const handle = async (deps, state, event) => {
  switch (event.type) {
    case 'approval.requested':
      return announceApproval(deps, event);
    case 'approval.decided':
    case 'approval.expired':
      return announceOutcome(deps, event);
    case 'alert':
      return onAlert(deps, event);
    default:
      break;
  }

  const described = await state.describe(event);

  if (described && described[0] <= levelOf(deps)) {
    state.lines.push(described[1]);
    // Only event types handled by the line writer reach this point.
    const id = event.data.jobId;
    const job =
      typeof id === 'string' && /^j_[a-z0-9]{20,30}$/i.test(id)
        ? short(id)
        : '';
    state.groupLines.push(`${event.type.replace('.', ' ')} ${job}`.trim());
  }
};

/**
 * Sends the batched progress lines as one message, counting what the rate limit
 * holds back.
 *
 * @param {HubDeps} deps - Hub dependencies
 * @param {ReporterState} state - Reporter state
 * @returns {Promise<void>}
 */
const flush = async ({ hub }, state) => {
  if (state.lines.length === 0) {
    return;
  }

  const batch = state.lines;
  const note =
    state.skipped > 0
      ? `\n_(${state.skipped} earlier update(s) skipped by the rate limit)_`
      : '';

  const groupText = state.groupLines.join('\n');
  state.groupLines = [];
  state.lines = [];

  const result = await hub.notifyNow({
    kind: 'progress',
    groupText: groupText + note,
    text: `${batch.join('\n')}${note}`,
  });

  state.skipped = result.pending ? state.skipped + batch.length : 0;
};

/**
 * The person who wrote a request themselves. One that a program of theirs
 * posted with a token names them too, but they may not have seen it.
 *
 * @param {HumanRequest} request - The request
 * @returns {string | null} The person's id
 */
const writerOf = ({ personId, source }) =>
  ['chat', 'web'].includes(source) ? personId : null;

/**
 * Lists requests waiting for human follow-up, with people's messages the
 * orchestrator is late with.
 *
 * @param {HubDeps} deps - Services and clock
 * @param {Set<string>} announced - Requests already reported
 * @returns {Promise<{ id: string, personId: string | null, line: string }[]>}
 * The waiting requests not reported yet
 */
const waitingRequests = async ({ services, clock }, announced) => {
  const human = await services.requests.unanswered(CHAT_WAIT_MS, 'human');
  const late = await services.requests.unanswered(CHAT_WAIT_MS, 'agent');

  return [...human, ...late.filter(writerOf)]
    .filter(
      request =>
        !request.approvalRef &&
        !announced.has(request.id) &&
        (request.source === 'chat' ||
          clock.now() - request.createdAt >= REQUEST_WAIT_MS)
    )
    .map(request => ({
      id: request.id,
      personId: writerOf(request),
      line: `- ${short(request.id)} ${truncate(request.title, REQUEST_TITLE_CHARS)} _(${senderById(request.fromLabel, short)})_`,
    }));
};

/**
 * Writes the "requests waiting" reminder.
 *
 * @param {{ line: string }[]} waiting - The waiting requests
 * @returns {string} The reminder as Markdown
 */
const waitingText = waiting => {
  const more =
    waiting.length > UNANSWERED_SHOWN
      ? [`_... and ${waiting.length - UNANSWERED_SHOWN} more_`]
      : [];

  return [
    `**${waiting.length}** request(s) waiting for an answer for 30 min or more:`,
    ...waiting.slice(0, UNANSWERED_SHOWN).map(request => request.line),
    ...more,
  ].join('\n');
};

/**
 * Who hears of which waiting requests: every owner of all of them, unless an
 * owner wrote one. Nobody is reminded of a message they sent themselves.
 *
 * @param {HubDeps} deps - People
 * @param {Awaited<ReturnType<typeof waitingRequests>>} waiting - The requests
 * @returns {Promise<{ recipientIds?: string[], requests: typeof waiting }[]>}
 * One entry per reminder to send
 */
const remindersFor = async ({ services }, waiting) => {
  const people = await services.people.list();
  const owners = recipientsFor(
    { permission: 'instance.owner', resource: { scope: 'system' } },
    people
  );
  const authors = new Set(waiting.map(request => request.personId));

  if (!owners.some(owner => authors.has(owner.id))) {
    return [{ requests: waiting }];
  }

  return owners
    .map(owner => ({
      recipientIds: [owner.id],
      requests: waiting.filter(request => request.personId !== owner.id),
    }))
    .filter(reminder => reminder.requests.length > 0);
};

/**
 * Reminds the channels of requests that waited 30 min or more, at most every 15
 * min.
 *
 * @param {HubDeps} deps - Hub dependencies
 * @param {ReporterState} state - Reporter state
 * @returns {Promise<void>}
 */
const checkUnanswered = async (deps, state) => {
  const { services, clock } = deps;
  const quiet = levelOf(deps) < 1;

  if (quiet || clock.now() - state.lastUnansweredAt < UNANSWERED_GAP_MS) {
    return;
  }

  const waiting = await waitingRequests(deps, state.announced);

  if (waiting.length === 0) {
    return;
  }

  const reminders = await remindersFor(deps, waiting);

  for (const { recipientIds, requests } of reminders) {
    state.lastUnansweredAt = clock.now();
    await enqueueInternal(
      services,
      {
        kind: 'request',
        text: waitingText(requests),
        ...(recipientIds && { recipientIds, ownerOnly: true }),
      },
      clock.now()
    );
  }

  for (const request of waiting) {
    state.announced.add(request.id);
  }

  trimOldest(state.announced, ANNOUNCED_KEPT);
};

/**
 * Runs `task` at every tick of an unref'd interval until `signal` aborts.
 *
 * @param {number} ms - Interval
 * @param {() => void} task - Work for each tick
 * @param {AbortSignal} signal - Stops the interval
 * @returns {void}
 */
const repeat = (ms, task, signal) => {
  const timer = setInterval(task, ms);

  timer.unref();
  signal.addEventListener('abort', () => clearInterval(timer), { once: true });
};

/**
 * Creates the reporter that turns bus events into chat: job and orchestrator
 * progress (batched, per `progress.level`, to channels with `progress: true`),
 * alerts, approval announcements and outcomes, and the "requests waiting"
 * reminder. Every step runs on one lane, in order.
 *
 * @param {HubDeps & ReporterDeps} deps - Hub dependencies, the bus and the
 * batch interval
 * @returns {ProgressReporter} The reporter
 */
export const createProgressReporter = deps => {
  const lane = createLane(error =>
    deps.log.warn({ err: error }, 'progress reporter step failed')
  );
  /** @type {ReporterState} */
  const state = {
    describe: createLineWriter(deps.services),
    lines: [],
    groupLines: [],
    skipped: 0,
    announced: new Set(),
    lastUnansweredAt: 0,
  };
  let stopped = new AbortController();

  return {
    /**
     * Subscribes to the bus and starts the batch and reminder timers.
     *
     * @returns {void}
     */
    start() {
      stopped = new AbortController();

      const { signal } = stopped;

      for (const pattern of PROGRESS_EVENT_PATTERNS) {
        const off = deps.events.on(pattern, event => {
          void lane.run(() => handle(deps, state, event));
        });

        signal.addEventListener('abort', off, { once: true });
      }

      repeat(
        deps.batchMs ?? DEFAULT_INTERVALS.batchMs,
        () => void lane.run(() => flush(deps, state)),
        signal
      );
      repeat(
        UNANSWERED_CHECK_MS,
        () => void lane.run(() => checkUnanswered(deps, state)),
        signal
      );
    },

    /**
     * Unsubscribes, stops the timers and waits for the work already queued.
     *
     * @returns {Promise<void>}
     */
    async stop() {
      stopped.abort();
      await lane.idle();
    },

    /**
     * Sends the batched lines now (tests, shutdown).
     *
     * @returns {Promise<void>}
     */
    flush: () => lane.run(() => flush(deps, state)),

    /**
     * Runs the waiting-requests check now.
     *
     * @returns {Promise<void>}
     */
    checkUnanswered: () => lane.run(() => checkUnanswered(deps, state)),

    /**
     * Waits until every event received so far has been handled.
     *
     * @returns {Promise<void>}
     */
    idle: () => lane.idle(),
  };
};
