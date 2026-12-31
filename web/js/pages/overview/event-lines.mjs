import { actorText } from '../../lib/actors.mjs';
import {
  approvalPath,
  decisionText,
  headline,
  stateLabel,
} from '../../lib/approvals.mjs';
import { gateFailureSummary } from '../../lib/gate-failure.mjs';
import { PUSH_CAUSES, pushLine } from '../../lib/push-outcome.mjs';
import { href } from '../../lib/router.mjs';
import { termsFailure } from '../../lib/terms.mjs';
import { orchestratorPath } from '../orchestrator/fleet.mjs';

/** @import { LiveEvent, TimelineKind } from '../../types.d.ts' */
/** @import { Titles } from '../../lib/job-titles.mjs' */
/** @import { PushCause } from '../../lib/push-outcome.mjs' */

/**
 * What one event says in the feed.
 *
 * @typedef {object} Line
 * @property {TimelineKind} kind - Its icon and colour
 * @property {string} label - What happened, e.g. `Job failed`
 * @property {string} step - The same in a job's progression: `failed`
 * @property {string} [text] - What it happened to, e.g. the job's title
 * @property {string} [name] - What names it without `text`: an approval's ref
 * @property {string} [note] - More about it, e.g. why the job failed
 * @property {string} [href] - Where `text` links to
 * @property {string | null} group - Subject key for looking up missing titles
 * @property {string} [jobId] - The job it is about
 */

/**
 * Kind of each job event, which also names its step in the job's
 * progression.
 */
export const JOB_EVENTS = /** @type {Record<string, TimelineKind>} */ ({
  'job.queued': 'queued',
  'job.started': 'started',
  'job.succeeded': 'finished',
  'job.failed': 'failed',
  'job.requeued': 'requeued',
  'job.parked': 'parked',
  'job.cancelled': 'cancelled',
});

/** Kind and label of the alerts the feed tells apart. */
const ALERT_KINDS = /** @type {Record<string, [TimelineKind, string]>} */ ({
  'node.stale': ['node-down', 'Node down'],
  'node.recovered': ['node-up', 'Node back'],
  'orchestrator.usage_limited': ['paused', 'Orchestrator paused'],
  'orchestrator.usage_restored': ['resumed', 'Orchestrator resumed'],
  'orchestrator.moved': ['resumed', 'Orchestrator failover'],
  'updates.security': ['security', 'Security advisories'],
  'updates.security.resolved': ['security-resolved', 'Advisories resolved'],
});

/** The page of the alerts that are about a page rather than their subject. */
const ALERT_PAGES = /** @type {Record<string, string>} */ ({
  'updates.security': '/updates',
  'updates.security.resolved': '/updates',
});

/**
 * Kind of each way an approval is decided; an expired or withdrawn one is
 * closed.
 */
const DECISIONS = /** @type {Record<string, TimelineKind>} */ ({
  approved: 'approval-approved',
  denied: 'approval-denied',
});

/** Where the page of each subject that has one of its own starts. */
const SUBJECT_PAGES = /** @type {Record<string, string>} */ ({
  job: '/jobs/',
  request: '/requests/',
});

/** The page listing each kind of subject that has none of its own. */
const AREA_PAGES = /** @type {Record<string, string>} */ ({
  approval: '/approvals',
  node: '/nodes',
  orchestrator: '/orchestrator',
});

/**
 * The page an event's subject has, if it has one.
 *
 * @param {LiveEvent['subject']} subject - What the event is about; an empty
 * id stands for its kind in general
 * @returns {string | undefined} The link target
 */
const subjectHref = subject => {
  const kind = subject?.kind ?? '';
  const page = SUBJECT_PAGES[kind];
  if (page && subject?.id) {
    return href(`${page}${encodeURIComponent(subject.id)}`);
  }

  return Object.hasOwn(AREA_PAGES, kind)
    ? href(/** @type {string} */ (AREA_PAGES[kind]))
    : undefined;
};

/**
 * Why a job is back in the queue. A human resuming or retrying it names
 * themselves (`by`); the queue's own retries after a failure or a usage limit
 * do not.
 *
 * @param {Record<string, any>} data - The `job.requeued` event's data
 * @param {Titles} titles - Known job titles, by id
 * @returns {string} e.g. `Resumed by Demo laptop`
 */
const requeueNote = (data, titles) => {
  if (data.reason === 'usage_limit') {
    return 'Usage limit reached: goes on with another account or after the reset';
  }

  if (data.reason === 'disk') {
    return 'Its node ran out of disk space: starts again without using up an attempt';
  }

  if (data.reason === 'connection') {
    return 'Its node went away: starts again without using up an attempt';
  }

  if (!data.by) {
    return 'Retries after a failed attempt';
  }

  const verb = data.reason === 'resume' ? 'Resumed' : 'Retried';

  return `${verb} by ${actorText(data.by, id => titles.get(id))}`;
};

/**
 * Why finished work is not on the Git host, and where it is.
 *
 * @param {Record<string, any>} data - Data of a job that succeeded
 * @returns {string} The note
 */
const unpushedNote = ({ pushCause, pushSkipped, savedOn }) => {
  const cause = pushSkipped ? 'local' : pushCause;
  const label = PUSH_CAUSES[/** @type {PushCause} */ (cause)] ?? '';
  return pushLine({
    label,
    node: typeof savedOn === 'string' ? savedOn : null,
  });
};

/**
 * Why a job event happened, when it says.
 *
 * @param {LiveEvent} event - A `job.*` event
 * @param {Titles} titles - Known job titles, by id
 * @returns {string | undefined} The note
 */
const jobNote = (event, titles) => {
  const data = event.data ?? {};
  switch (event.type) {
    case 'job.failed': {
      const failure = termsFailure(data.error, data.provider);
      return failure
        ? `Terms review needed for ${failure.name}`
        : (gateFailureSummary(data) ?? (data.error || undefined));
    }
    case 'job.requeued':
      return requeueNote(data, titles);
    case 'job.parked':
      return data.reason === 'held'
        ? undefined
        : 'Out of attempts, needs a person';
    case 'job.succeeded':
      return data.branchNotPushed ? unpushedNote(data) : undefined;
    case 'job.cancelled':
      return data.by
        ? `Cancelled by ${actorText(data.by, id => titles.get(id))}`
        : undefined;
    default:
      return undefined;
  }
};

/**
 * The line of a job event.
 *
 * @param {LiveEvent} event - A `job.*` event
 * @param {Titles} titles - Known job titles, by id
 * @returns {Line} e.g. `Job failed`, `Fix login`, `exit 1`
 */
const jobLine = (event, titles) => {
  const kind = /** @type {TimelineKind} */ (JOB_EVENTS[event.type]);
  const step = event.data?.reason === 'held' ? 'held' : kind;
  const id = String(event.subject?.id ?? event.data?.jobId ?? '');

  return {
    kind,
    label: `Job ${step}`,
    step,
    text: event.data?.title || titles.get(id),
    name: 'A job',
    note: jobNote(event, titles),
    jobId: id,
    href: subjectHref({ kind: 'job', id }),
    group: id ? `job:${id}` : null,
  };
};

/**
 * Match a decision to its original request even when its short ref is absent.
 * @param {LiveEvent['subject']} subject - Approval subject
 * @returns {string | null} The approval's timeline grouping key, or null
 */
const subjectGroup = subject => (subject ? `approval:${subject.id}` : null);

/**
 * The line of an approval event: what was asked, or how it ended and who
 * decided, linked to the approval on its own.
 *
 * @param {LiveEvent} event - An `approval.*` event
 * @returns {Line} e.g. `Approval denied`, `K7QF`, `Denied by Robin via
 * Discord`
 */
const approvalLine = event => {
  const data = event.data ?? {};
  const ref = String(data.ref ?? event.subject?.id ?? '');
  const common = {
    name: ref,
    href: ref ? href(approvalPath(ref)) : subjectHref(event.subject),
    group: subjectGroup(event.subject),
  };

  if (event.type === 'approval.requested') {
    const what = data.summary ? headline(String(data.summary)) : '';

    return {
      ...common,
      kind: ['land', 'merge'].includes(data.kind)
        ? 'merge'
        : 'approval-requested',
      label: 'Approval requested',
      step: 'requested',
      text: what ? `${ref}: ${what}` : undefined,
    };
  }

  const state =
    event.type === 'approval.expired'
      ? 'expired'
      : String(data.state ?? 'decided');
  const step = stateLabel(state);

  return {
    ...common,
    kind: DECISIONS[state] ?? 'approval-closed',
    label: `Approval ${step}`,
    step,
    note: decisionText({
      state,
      decidedBy: data.by ?? null,
      decidedVia: data.via ?? null,
    }),
  };
};

/**
 * The line of an alert: a node going down or coming back, the orchestrator
 * pausing on its usage limit or resuming, or anything else as a plain alert,
 * linked to the orchestrator's own tab when it is about one.
 *
 * @param {LiveEvent} event - An `alert` event
 * @returns {Line} e.g. `Node down`, `Node node-3 stopped heartbeating…`
 */
const alertLine = event => {
  const data = event.data ?? {};
  const [kind, label] = ALERT_KINDS[data.kind] ?? ['other', 'Alert'];
  // An alert without a subject still names its area: `node.stale`.
  const area = { kind: String(data.kind ?? '').split('.')[0] ?? '', id: '' };
  // An orchestrator's subject is its node: its own tab is by its id.
  const orchestrator = data.orchestratorId
    ? href(orchestratorPath(String(data.orchestratorId)))
    : undefined;
  const page = Object.hasOwn(ALERT_PAGES, data.kind)
    ? href(ALERT_PAGES[data.kind] ?? '')
    : undefined;

  return {
    kind,
    label,
    step: label,
    text: data.alertTitle || data.text || undefined,
    href: orchestrator ?? page ?? subjectHref(event.subject ?? area),
    group: null,
  };
};

/**
 * What an event says in the activity feed.
 *
 * @param {LiveEvent} event - The event
 * @param {Titles} [titles] - Known job titles, by id
 * @returns {Line} Its line
 */
export const describeEvent = (event, titles = new Map()) => {
  const data = event.data ?? {};
  switch (event.type) {
    case 'request.posted':
      return {
        kind: 'request',
        label: 'Request opened',
        step: 'opened',
        text: data.title || undefined,
        name: 'Untitled request',
        note: data.from ? `From ${data.from}` : undefined,
        href: subjectHref(event.subject),
        group: null,
      };
    case 'approval.requested':
    case 'approval.decided':
    case 'approval.expired':
      return approvalLine(event);
    case 'alert':
      return alertLine(event);
    default: {
      if (Object.hasOwn(JOB_EVENTS, event.type)) {
        return jobLine(event, titles);
      }

      return {
        kind: 'other',
        label: event.type,
        step: event.type,
        name: event.subject?.id ?? '',
        href: subjectHref(event.subject),
        group: null,
      };
    }
  }
};
