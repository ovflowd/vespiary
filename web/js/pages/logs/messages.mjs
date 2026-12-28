import { bytes, platformLabel, plural } from '../../lib/format.mjs';
import { kindInfo } from '../../lib/integration-kinds.mjs';
import { href } from '../../lib/router.mjs';
import { settingName } from '../../lib/setting-names.mjs';
import { orchestratorPath } from '../orchestrator/fleet.mjs';
import { describeEvent, JOB_EVENTS } from '../overview/event-lines.mjs';
import { dataId } from '../security/names.mjs';
import { auditMessage } from './actions.mjs';
import {
  inside,
  job,
  label,
  projectPart,
  subjectId,
  who,
  words,
} from './references.mjs';

/** @import { Line } from '../overview/event-lines.mjs' */
/** @import { LogEntry } from './rows.mjs' */
/** @import { LiveEvent } from '../../types.d.ts' */
/** @import {Part} from '../../components/log-table.mjs' */
/** @import {Message,Names} from './references.mjs' */

/**
 * The common names in a live or stored event.
 * @param {LogEntry} entry - The event
 * @param {Names} names - Available names
 * @returns {{
 * type: string;
 * d: LiveEvent['data'];
 * id: string;
 * line: Line;
 * names: Names;
 * by: string;
 * author: string;
 * node: string;
 * title: string | {text: string; href: string};
 * person: Part;
 * request: string;
 * account: string | undefined;
 * project: Part | undefined
 * }} The event and resolved names used to format its log message
 */
const context = (entry, names) => {
  const { type, data: d, subject } = entry;
  const id = subjectId(subject) ?? '';
  const by = d.by ? inside(who(d.by, names)) : '';
  const personId = dataId('personId', d.personId);
  const via = type === 'messaging.inbound' ? 'chat' : d.source;
  const text = label(names, personId) || d.from || 'Someone';
  const event = /** @type {LiveEvent} */ (/** @type {unknown} */ (entry));
  const line = describeEvent({ ...event, data: { ...d, by } });
  return {
    type,
    d,
    id,
    line,
    names,
    by,
    author: by ? ` by ${by}` : '',
    node: label(names, dataId('nodeId', d.nodeId ?? id)) || d.name || 'A node',
    title: job(
      dataId('jobId', d.jobId) ?? dataId('jobId', id) ?? '',
      names,
      d.title
    ),
    person: personId ? { text, personId, via } : text,
    request:
      label(names, dataId('requestId', d.requestId ?? id)) || 'A request',
    account: label(names, dataId('accountId', d.accountId)),
    project: projectPart(names, dataId('projectId', d.projectId)),
  };
};

/** @typedef {ReturnType<typeof context>} Context */

/**
 * Batch updates and wake-ups include a link for every listed job.
 * @param {Context} context - Event fields
 * @returns {Part[]} Message and titles
 */
const batch = ({ d, type, names, author }) => {
  const jobs = Array.isArray(d.jobIds) ? d.jobIds : [];
  const count = plural(d.deleted ?? jobs.length, 'job');
  let action = d.acked ? 'Acknowledged' : 'Updated';
  if (d.deleted) {
    action = 'Deleted';
  }
  const wake =
    d.reason === 'manual'
      ? 'Woken manually'
      : `Woken for ${d.reason ?? 'work'}`;
  /** @type {Part[]} */
  const parts = [
    type === 'job.updated'
      ? `${action} ${count}${author}`
      : wake + (jobs.length ? `: ${count}` : author),
  ];
  if (d.deleted) {
    return parts;
  }

  const links = Array.from(jobs, (key, index) => [
    index ? ', ' : ' · ',
    job(key, names),
  ]);

  return parts.concat(links.flat());
};

/** @typedef {Pick<Message, 'parts' | 'by'>} Said */

/**
 * Who changed something, where the heading says what.
 *
 * @param {Part} by - Who, empty when not recorded
 * @param {Part|undefined} [name] - What it was about
 * @param {string} [state] - What became of it
 * @returns {Said} e.g. `Messaging`, by `the CLI`
 */
const changed = (by, name, state = '') => ({
  parts: name ? [name, state].filter(Boolean) : [],
  by: by ? [by] : undefined,
});

/**
 * What an event was about and how that is now, as far as it says.
 *
 * @param {Part|undefined} name - What it was about
 * @param {string|undefined} state - Its state
 * @returns {Part[]} e.g. `acme-web · CI failing`
 */
const about = (name, state) =>
  name && state ? [name, ` · ${state}`] : [name || state || ''];

/** @type {[string,(context:Context)=>Part[]|Said][]} */
const TEMPLATES = [
  ['job.updated', batch],
  [
    'job.limits',
    ({ title, node }) => [title, ` · Resource limits reported by ${node}`],
  ],
  [
    'job.review',
    ({ title, d }) => [title, ` · Autopilot ${d.status ?? 'updated'}`],
  ],
  ['orchestrator.nudged', batch],
  [
    'job.leased',
    ({ title, node, d }) => {
      const attempt =
        d.attempt && d.maxAttempts
          ? ` (attempt ${d.attempt}/${d.maxAttempts})`
          : '';
      return [title, ` leased on ${node}${attempt}`];
    },
  ],
  ['job.progress', ({ title, d }) => [title, ` · ${d.text}`]],
  [
    'job.moved',
    ({ title, by, d }) =>
      changed(
        by,
        title,
        d.to === 'priority'
          ? ` · Priority set to ${d.priority}`
          : ` moved to ${d.to}`
      ),
  ],
  ['merge.updated', ({ project }) => changed('', project)],
  [
    'queue.cleared',
    ({ author, d, project }) => [
      `Cleared ${plural(d.count, 'job')}`,
      ...(project ? [' from ', project] : []),
      author,
    ],
  ],
  [
    'request.posted',
    ({ request, person, d }) => [
      (typeof d.title === 'string' && d.title) || request,
      ' · From ',
      person,
    ],
  ],
  [
    'request.replied',
    ({ by, request, person }) =>
      changed(
        by || (typeof person === 'string' ? inside(person) : person),
        request
      ),
  ],
  [
    'request.escalated',
    ({ request, d }) => {
      const waiting =
        d.waitingOn === 'agent'
          ? 'The orchestrator has not answered yet'
          : 'Waits for an owner';
      return [`${request} · ${d.ref ? 'Needs an approval' : waiting}`];
    },
  ],
  ['request.closed', ({ by, request }) => changed(by, request)],
  ['request.reopened', ({ by, request }) => changed(by, request)],
  [
    'approval.requested',
    ({ d }) => [String(d.summary || d.kind || 'Approval needed')],
  ],
  [
    'approval.expired',
    ({ line, d }) => [String(line.note || d.kind || line.label)],
  ],
  [
    'approval.decided',
    ({ line, d }) => [String(line.note || d.kind || line.label)],
  ],
  ['board.updated', ({ by }) => changed(by)],
  [
    'orchestrator.state',
    ({ d, account }) => [
      [d.previous, d.state].filter(Boolean).join(' → '),
      account ? ` · ${account}` : '',
    ],
  ],
  ['orchestrator.restarted', ({ by, d }) => changed(by, d.reason || undefined)],
  [
    'orchestrator.handoff',
    ({ d, names, id }) => [
      `${label(names, id) ?? words(d.kind || 'work')}: ${d.from} → ${d.to}`,
    ],
  ],
  ['node.joined', ({ node }) => [node]],
  ['node.left', ({ node }) => [node]],
  [
    'node.draining',
    ({ node, by, d }) =>
      changed(
        by,
        node,
        d.draining ? ' started draining' : ' is accepting jobs'
      ),
  ],
  ['node.capabilities', ({ node, by }) => changed(by, node)],
  ['node.tunnel', ({ node, d }) => [node + (d.resumed ? ', resumed' : '')]],
  [
    'leader.changed',
    ({ node, d }) => [node + (d.leader ? ' became leader' : ' stepped down')],
  ],
  [
    'runner.updated',
    ({ by, d, names }) =>
      changed(by, label(names, dataId('poolId', d.poolId)) || d.name),
  ],
  [
    'runner.message',
    ({ d }) => [`Message from ${d.from} to ${d.to ?? 'everyone'}`],
  ],
  ['integration.terms', ({ d }) => (d.kind ? [kindInfo(d.kind).label] : [])],
  [
    'ci.updated',
    ({ d, project }) => about(project, d.state && `CI ${d.state}`),
  ],
  [
    'git.updated',
    ({ d, names, id }) => [label(names, id) || words(d.kind || 'A setting')],
  ],
  ['source.updated', ({ d, project }) => about(project, d.state)],
  [
    'settings.changed',
    ({ by, d }) => changed(by, settingName(d.section || 'system')),
  ],
  [
    'messaging.status',
    ({ d }) => [
      [platformLabel(d.platform), d.status, d.detail || d.reason]
        .filter(Boolean)
        .join(' · '),
    ],
  ],
  [
    'messaging.inbound',
    ({ person, d }) => [person, ` via ${platformLabel(d.platform)}`],
  ],
  [
    'messaging.notify',
    ({ by, d }) =>
      typeof d.text === 'string' && d.text ? [d.text] : changed(by),
  ],
  ['data.changed', ({ d }) => [`${words(d.area || 'data')} changed`]],
  ['webchat.message', ({ person }) => ['For ', person]],
  ['notification.read', () => []],
  [
    'janitor.pass',
    ({ d }) => {
      const rows = Object.values(d.pruned ?? {}).reduce(
        (sum, count) => sum + (typeof count === 'number' ? count : 0),
        0
      );
      return [
        `Deleted ${rows} rows and ${d.actions ?? 0} files or folders, freed ${bytes(d.freedBytes ?? 0)}`,
      ];
    },
  ],
  [
    'daemon.log',
    ({ d }) => [
      [
        d.component ? `${d.component}:` : '',
        d.msg,
        d.error ? `(${d.error})` : '',
      ]
        .filter(Boolean)
        .join(' '),
    ],
  ],
  ['alert.changed', ({ d }) => [`Alerts closed or reopened: ${d.count}`]],
  [
    'alert',
    ({ line, d }) => [(typeof d.text === 'string' && d.text) || line.label],
  ],
];
const templates = new Map(TEMPLATES);

/** Headings of events whose code does not read as one. */
const HEADINGS = new Map([
  ['alert.changed', 'Alerts changed'],
  ['git.updated', 'Git settings changed'],
  ['integration.terms', 'Terms accepted'],
  ['job.leased', 'Job taken'],
  ['job.review', 'Review updated'],
  ['merge.updated', 'Merge queue updated'],
  ['messaging.inbound', 'Chat message received'],
  ['messaging.notify', 'Notification sent'],
  ['messaging.status', 'Chat channel'],
  ['notification.read', 'Notifications read'],
  ['request.escalated', 'Request waits'],
  ['source.updated', 'File remote updated'],
  ['webchat.message', 'Dashboard chat message'],
]);

/**
 * Dynamic event headings supplement the activity feed.
 * @param {Context} context - Event fields
 * @returns {string} Heading
 */
const heading = ({ type, d, line }) => {
  if (type === 'daemon.log') {
    return d.level === 'fatal' ? 'Daemon failed' : 'Daemon error';
  }
  if (type === 'node.tunnel') {
    return d.state === 'down' ? 'Tunnel down' : 'Tunnel up';
  }
  return HEADINGS.get(type) ?? (line.label === type ? words(type) : line.label);
};

/**
 * Format both stored and live rows, leaving new kinds to the field renderer.
 * @param {LogEntry} entry - Log record
 * @param {Names} names - Available names
 * @returns {Message|null} The message or null for a new kind
 */
export const message = (entry, names) => {
  if (entry.source === 'audit') {
    return auditMessage(entry, names);
  }
  if (!templates.has(entry.type) && !Object.hasOwn(JOB_EVENTS, entry.type)) {
    return null;
  }
  const ctx = context(entry, names);
  const { line, type, title } = ctx;
  const template = templates.get(type);
  const made = template
    ? template(ctx)
    : [title, line.note ? ` · ${line.note}` : ''];
  let link = line.href;
  if (type.startsWith('job.') && typeof title !== 'string') {
    link = title.href;
  }
  if (type.startsWith('orchestrator.') && ctx.d.orchestratorId) {
    link = href(orchestratorPath(ctx.d.orchestratorId));
  }
  return {
    ...(Array.isArray(made) ? { parts: made } : made),
    label: heading(ctx),
    href: link,
  };
};
