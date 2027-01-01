import { recipientsFor } from '#access/index.mjs';
import { trimOldest } from '#core/collections.mjs';
import { publicEventData } from '#services/logs/redaction.mjs';
import { alertProject, classify } from '#services/notification-posts.mjs';
import { senderById } from '#web/lib/actors.mjs';

import { alertBody, isOfToken } from './alert-body.mjs';
import { announceApproval, announceOutcome } from './approval-notices.mjs';
import { lineExcerpt } from './approval-text.mjs';
import {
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
import { shortId } from './format.mjs';
import { enqueueInternal } from './outbox.mjs';
import { createLineWriter, groupLine, short } from './progress-lines.mjs';
import { gaveUpNotice, isLanding } from './quiet-defaults.mjs';
import { humanRequest } from './request-notices.mjs';
import { wanted } from './schedule.mjs';
import { marked, oneLine } from './style.mjs';
import { createLane } from './task-runners.mjs';
import { tellOfToken } from './token-notices.mjs';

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

/** @typedef {keyof typeof PROGRESS_LEVELS} Level */

/** @param {(preset: Level) => boolean} sends - Whether a preset includes it
 * @returns {Level[]} Every preset that does
 */
const presetsWhere = sends =>
  /** @type {Level[]} */ (Object.keys(PROGRESS_LEVELS)).filter(sends);

/**
 * The current progress level as a number.
 *
 * @param {HubDeps} deps - Hub with the settings
 * @returns {number} 0 quiet, 1 normal, 2 verbose
 */
const levelOf = ({ hub }) =>
  PROGRESS_LEVELS[hub.messagingSettings().progress.level];

/** @param {string} source - Producer
 * @param {number} level - Severity index
 * @returns {'questions'|'usage'|'errors'|'warnings'|'info'} Chat category
 */
const alertCategory = (source, level) => {
  if (
    source === 'request.blocker' ||
    /^orchestrator\.(?:needs_login|needs_setup|prompt|dialog)$/.test(source)
  ) {
    return 'questions';
  }
  if (
    /^(usage\.|orchestrator\.usage_|executor\.provider_(?:exhausted|available))/.test(
      source
    )
  ) {
    return 'usage';
  }
  if (
    level === 0 ||
    /^messaging\.(?:ambiguous|unchecked|unnamed)_sender$/.test(source) ||
    /^orchestrator\.(?:blocked|failed|stale)$/.test(source)
  ) {
    return 'errors';
  }
  return level === 1 ? 'warnings' : 'info';
};

/**
 * Queues a scoped alert. Explicit rules take precedence over broadcasts.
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
  const { name, alertLevel, source, category, presets, enabled, quietDefault } =
    alertPolicy(deps, data);
  if (!enabled && !deps.hub.messagingSettings().notifications) {
    return;
  }

  const project = await alertProject(deps.services, event);
  const projectId = project?.id;
  const { title, text } = await alertBody(deps.services, event, {
    data,
    category,
    project,
  });
  const { cause, base } = data.details ?? {};
  const kind = classify(
    String(data.kind ?? 'Alert'),
    String(data.text ?? ''),
    name
  );
  await enqueueInternal(
    deps.services,
    {
      kind: 'alert',
      warningKey:
        category === 'warnings'
          ? JSON.stringify([
              projectId,
              source,
              event.subjectKind,
              event.subjectId,
              data.accountId,
              data.orchestratorId,
              cause,
              text,
              ...(base === undefined ? [] : [base]),
            ])
          : undefined,
      category,
      presets,
      quietDefault,
      requestId: source === 'request.blocker' ? data.requestId : undefined,
      alertEventId: event.id,
      groupText: `${['Critical alert', 'Warning', 'Notice'][alertLevel]}${kind === 'alert' ? '' : ` (${kind})`}. Details are under Alerts on the dashboard.`,
      title,
      text,
      to: alertLevel === 0 && !project ? ['role:owner'] : [],
      ownerOnly: !project,
      projectId,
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
    case 'request.posted':
    case 'request.escalated':
    case 'request.reopened':
      return humanRequest(deps, event);
    case 'alert':
      return isOfToken(event.data)
        ? tellOfToken(deps, event)
        : onAlert(deps, event);
    default:
      break;
  }

  return progressLine(deps, state, event);
};

/** @param {VespiaryEvent} event - Job or system event
 * @param {number} level - Legacy threshold
 * @returns {'finished'|'failed'|'errors'|'progress'} Chat category
 */
const lineCategory = ({ type, data }, level) => {
  if (type === 'job.succeeded') {
    return 'finished';
  }
  // Somebody held it: nothing failed.
  if (
    type === 'job.failed' ||
    (type === 'job.parked' && data.reason !== 'held')
  ) {
    return 'failed';
  }
  return level === 0 ? 'errors' : 'progress';
};

/** @param {HubDeps} deps - Messaging
 * @param {ReporterState} state - Legacy progress batch
 * @param {VespiaryEvent} event - Job or system event
 */
const progressLine = async (deps, state, event) => {
  const described = await state.describe(event);

  if (described) {
    // Only event types handled by the line writer reach this point.
    const groupText = groupLine(event);
    const settings = deps.hub.messagingSettings();
    const category = lineCategory(event, described[0]);
    const presets = presetsWhere(
      preset =>
        preset !== 'attention' && described[0] <= PROGRESS_LEVELS[preset]
    );
    const enabled = presets.includes(settings.progress.level);
    const { level } = settings.progress;
    const { own, atOnce } = await gaveUpNotice(deps.services, event, level);
    if (settings.notifications || atOnce) {
      const notice = { category, presets, ...own };
      if (wanted(deps.hub, notice)) {
        await enqueueInternal(
          deps.services,
          { kind: 'progress', ...notice, groupText, text: described[1] },
          deps.clock.now()
        );
      }
    } else if (enabled) {
      state.lines.push(marked(category, described[1]));
      state.groupLines.push(marked(category, groupText));
    }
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
      line: `- ${short(request.id)} ${lineExcerpt(request.title, REQUEST_TITLE_CHARS)} _(${oneLine(senderById(request.fromLabel, shortId))})_`,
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
    `**${waiting.length}** ${waiting.length === 1 ? 'request' : 'requests'} waiting for an answer for 30 min or more:`,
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
  const settings = deps.hub.messagingSettings();
  const quiet = levelOf(deps) < 1 || settings.notifications;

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
        category: 'questions',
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

/** @param {HubDeps} deps - Current preset
 * @param {Record<string,any>} data - Alert properties
 * @returns {{name:string,alertLevel:number,source:string,category:ReturnType<typeof alertCategory>,presets:Level[],enabled:boolean,quietDefault?:'daily'}} Default routing
 */
const alertPolicy = (deps, data) => {
  const name = String(data.level ?? 'warn');
  const alertLevel = Object.hasOwn(ALERT_LEVELS, name)
    ? ALERT_LEVELS[/** @type {keyof typeof ALERT_LEVELS} */ (name)]
    : 1;

  const source = String(data.kind ?? '');
  const category = alertCategory(source, alertLevel);
  const presets = presetsWhere(preset =>
    preset === 'attention'
      ? category === 'questions'
      : alertLevel <= PROGRESS_LEVELS[preset] || data.broadcast === true
  );
  const { level } = deps.hub.messagingSettings().progress;
  const quietDefault =
    level === 'attention' && isLanding(data)
      ? /** @type {const} */ ('daily')
      : undefined;
  const enabled = presets.includes(level) || Boolean(quietDefault);
  return { name, alertLevel, source, category, presets, enabled, quietDefault };
};
