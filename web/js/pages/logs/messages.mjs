import { bytes, plural } from '../../lib/format.mjs';
import { href } from '../../lib/router.mjs';
import { orchestratorPath } from '../orchestrator/fleet.mjs';
import { describeEvent, JOB_EVENTS } from '../overview/event-lines.mjs';
import { dataId } from '../security/names.mjs';
import { auditMessage } from './actions.mjs';
import {
  job,
  label,
  projectPart,
  subjectId,
  who,
  words,
} from './references.mjs';

/** @import { LogEntry } from './rows.mjs' */
/** @import { LiveEvent } from '../../types.d.ts' */
/** @import {Part} from '../../components/log-table.mjs' */
/** @import {Message,Names} from './references.mjs' */

/**
 * The common names in a live or stored event.
 * @param {LogEntry} entry - The event
 * @param {Names} names - Available names
 * @returns The context for one template
 */
const context = (entry, names) => {
  const { type, data: d, subject } = entry;
  const id = subjectId(subject) ?? '';
  const by = d.by ? who(d.by, names) : '';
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
    request: label(names, dataId('requestId', d.requestId ?? id)) || 'Request',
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
  if (!d.deleted) {
    for (const [index, key] of jobs.entries()) {
      parts.push(index ? ', ' : ' · ', job(key, names));
    }
  }
  return parts;
};

/** @type {Map<string,(context:Context)=>Part[]>} */
const templates = new Map([
  ['job.updated', batch],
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
    ({ title, author, d }) => [
      title,
      d.to === 'priority'
        ? ` · Priority set to ${d.priority}${author}`
        : ` moved to ${d.to}${author}`,
    ],
  ],
  ['merge.updated', () => ['Merge queue updated']],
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
    ({ by, request, person }) => [by || person, ` replied to ${request}`],
  ],
  [
    'request.escalated',
    ({ request, d }) => {
      if (d.ref) {
        return [`Requested approval for ${request}`];
      }

      return [
        d.waitingOn === 'agent'
          ? `The orchestrator has not answered ${request} yet`
          : `Handed off ${request} to an owner`,
      ];
    },
  ],
  ['request.closed', ({ author, request }) => [request + author]],
  ['request.reopened', ({ author, request }) => [request + author]],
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
  ['board.updated', ({ author }) => [`Board updated${author}`]],
  [
    'orchestrator.state',
    ({ d, account }) => [
      [d.previous, d.state].filter(Boolean).join(' → '),
      account ? ` · ${account}` : '',
    ],
  ],
  [
    'orchestrator.restarted',
    ({ author, d }) => [
      `Restarted${author}${d.reason ? ` · ${d.reason}` : ''}`,
    ],
  ],
  [
    'orchestrator.handoff',
    ({ d, names, id }) => [
      `${label(names, id) ?? words(d.kind || 'work')}: ${d.from} → ${d.to}`,
    ],
  ],
  ['node.joined', ({ node }) => [`${node} joined the cluster`]],
  ['node.left', ({ node }) => [`${node} left the cluster`]],
  [
    'node.draining',
    ({ node, author, d }) => [
      node + (d.draining ? ' is draining' : ' is accepting jobs') + author,
    ],
  ],
  [
    'node.capabilities',
    ({ node, author }) => [`${node} updated its capabilities${author}`],
  ],
  ['node.tunnel', ({ node, d }) => [node + (d.resumed ? ', resumed' : '')]],
  [
    'leader.changed',
    ({ node, d }) => [node + (d.leader ? ' became leader' : ' stepped down')],
  ],
  [
    'runner.updated',
    ({ author, d, names }) => [
      `${label(names, dataId('poolId', d.poolId)) || d.name || 'Runner pool'} updated${author}`,
    ],
  ],
  [
    'runner.message',
    ({ d }) => [`Message from ${d.from} to ${d.to ?? 'everyone'}`],
  ],
  [
    'integration.terms',
    ({ d }) => [`${words(d.kind || 'Integration')} terms acknowledged`],
  ],
  [
    'ci.updated',
    ({ d, project }) => [
      `${project || 'Project'} · CI ${d.state ?? 'updated'}`,
    ],
  ],
  [
    'git.updated',
    ({ d, names, id }) => [
      `${label(names, id) || words(d.kind || 'Git configuration')} updated`,
    ],
  ],
  [
    'source.updated',
    ({ d, project }) => [
      project || 'Source',
      ` · ${d.state || 'Remote updated'}`,
    ],
  ],
  [
    'settings.changed',
    ({ author, d }) => [
      `${words(d.section || 'system')} settings changed${author}`,
    ],
  ],
  [
    'messaging.status',
    ({ d }) => [
      [d.platform, d.status, d.detail || d.reason].filter(Boolean).join(' · '),
    ],
  ],
  [
    'messaging.inbound',
    ({ person, d }) => [person, ` sent a message via ${d.platform}`],
  ],
  [
    'messaging.notify',
    ({ author, d }) => [
      (typeof d.text === 'string' && d.text) || `Notification sent${author}`,
    ],
  ],
  ['webchat.message', ({ person }) => ['Chat message for ', person]],
  ['notification.read', () => ['Notification read status changed']],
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
  return line.label === type ? words(type) : line.label;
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
  const parts = template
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
    parts,
    label: heading(ctx),
    href: link,
  };
};
