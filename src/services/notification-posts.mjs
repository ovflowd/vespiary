import { projectResource, recipientsFor } from '#access/index.mjs';
import { hasErrorCode } from '#core/errors.mjs';

import { orchestratorOf } from './events-log.mjs';
import { item } from './notification-sources.mjs';

/** @import {Services, WebChatMessageInput} from './types.d.ts' */
/** @import {VespiaryEvent} from '#core/types.d.ts' */
/** @import {Item, Scope} from './notification-sources.mjs' */

const day = 86400000;
const paths = new Map([
  ['ci', '/queue'],
  ['terms', '/integrations/installed'],
  ['request', '/requests'],
  ['security', '/security'],
  ['activity', '/queue'],
]);
const live = new Set([
  'usage.high',
  'usage.normal',
  'request.blocker',
  'request.stale',
  'node.stale',
  'updates.security',
  'orchestrator.needs_login',
  'orchestrator.needs_setup',
]);

/**
 * A transport warning can describe a routine transition. Only an explicit
 * decision, human intervention or failure should add to the bell.
 * @param {string} kind - Machine event name or formatted notice heading
 * @param {string} text - Message body
 * @param {string} [level] - Event log level
 */
export const classify = (kind, text, level) => {
  if (
    /^(?:progress|queue[. ]progress|job[. ](?:done|succeeded|progress)|usage\b.*|orchestrator\.(?:recovered|usage_\w+))$/i.test(
      kind
    )
  ) {
    return 'activity';
  }
  if (/^(?:terms|terms\.review|review terms)$/i.test(kind)) {
    return 'terms';
  }
  if (/^security\b/i.test(kind)) {
    return 'security';
  }
  if (
    /^(?:ci[. ](?:failed|red)|red ci)$/i.test(kind) ||
    (kind === 'job' && /Required CI failed/i.test(text))
  ) {
    return 'ci';
  }
  if (/^(?:question for you|requests waiting)$/i.test(kind)) {
    return 'request';
  }
  if (
    level === 'error' ||
    /^(?:orchestrator[. ](?:blocked|prompt|dialog|failed|stale)|error|job\.failed)$/i.test(
      kind
    ) ||
    (kind === 'job' &&
      level === 'warn' &&
      / failed | unknown: verify /.test(text))
  ) {
    return 'alert';
  }
  return 'activity';
};

/** @param {string} text - A web message as sent by formatMessage */
const heading = text =>
  text
    .split('\n', 1)[0]
    .replace(/^[^*]*\*\*(.+)\*\*$/, '$1')
    .replace(/^Alert: /, '');

/**
 * Conversation replies and digests have separate read state and must never
 * feed back into the inbox.
 * @param {WebChatMessageInput} input - One web delivery
 */
export const postKind = input => {
  if (input.direction !== 'out' || input.requestId || input.notificationKeys) {
    return null;
  }
  if (input.kind === 'progress') {
    return 'activity';
  }
  if (
    input.kind === 'notice' ||
    (input.kind === 'text' && input.text.startsWith('ℹ️ **'))
  ) {
    const source = heading(input.text);
    // Reminders and forwarded alerts already have a live source. A copy
    // must not reopen an answered request or a resolved incident.
    if (
      source === 'Requests waiting' ||
      input.text.startsWith('⚠️ **Alert: ')
    ) {
      return null;
    }
    return classify(source, input.text);
  }
  return null;
};

/** @param {string} kind - Classified notification kind
 * @param {string} source - Event name or heading */
const activityOf = (kind, source) => {
  if (kind !== 'activity') {
    return undefined;
  }
  if (/usage/i.test(source)) {
    return 'usage';
  }
  if (/^orchestrator/i.test(source)) {
    return 'orchestrator';
  }
  if (/^job[. ](?:done|succeeded)$/i.test(source)) {
    return 'finished';
  }
  if (/^queue/i.test(source)) {
    return 'queue';
  }
  if (/^(progress|job)/i.test(source)) {
    return 'progress';
  }
  return 'status';
};

/** @param {string} kind - Notification kind */
const severityOf = kind => {
  if (kind === 'activity') {
    return 'info';
  }
  return ['request', 'terms'].includes(kind) ? 'warning' : 'critical';
};

/**
 * Cache the most recent return to work per orchestrator for this snapshot.
 * An older episode stays resolved if the orchestrator goes stale again.
 * @param {Services} s - Live sources
 */
export const recoveries = s => {
  /** @type {Map<string,{at:number,id:number}> | undefined} */
  let latest;
  /**
   * @param {string} id - Orchestrator
   * @param {number} at - Delivery time
   * @param {number} [cursor] - Event order breaks ties within a millisecond
   */
  return async (id, at, cursor) => {
    if (!latest) {
      latest = new Map();
      const states = await s.eventsLog.recent({
        types: ['orchestrator.state'],
        limit: 500,
      });
      for (const event of states) {
        const name = orchestratorOf(event);
        if (
          !latest.has(name) &&
          ['working', 'idle', 'recovered'].includes(String(event.data.state))
        ) {
          latest.set(name, event);
        }
      }
    }
    const state = latest.get(id);
    return state && (cursor ? state.id > cursor : state.at >= at);
  };
};

/**
 * @param {Services} services - Current jobs and projects
 * @param {VespiaryEvent} event - Source event
 */
export const alertProject = async (services, event) => {
  if (event.subjectKind !== 'job' || !event.subjectId) {
    return null;
  }
  try {
    const job = await services.jobs.get(event.subjectId);
    return services.projects.find(job.projectId, { idOnly: true });
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return null;
    }
    throw error;
  }
};

/**
 * @param {Services} services - Current jobs and projects
 * @param {VespiaryEvent} event - Alert being read
 * @param {NonNullable<Scope['person']>} person - Current caller
 */
export const canReadAlert = async (services, event, person) => {
  const project = await alertProject(services, event);
  const kind = classify(
    String(event.data.kind),
    String(event.data.text),
    String(event.data.level)
  );
  return alertVisible({ person, projectIds: null }, kind, project);
};

/**
 * Newest first lets an explicit recovery close only earlier episodes.
 * @param {Services} s - Live sources
 * @param {number} now - Clock
 * @param {Item[]} rows - Scoped inbox
 * @param {{ recovered: ReturnType<typeof recoveries>, scope: Scope }} options - Current visibility and resolution checks
 */
export const alertNotices = async (s, now, rows, { recovered, scope }) => {
  const recent = await s.eventsLog.recent({ types: ['alert'], limit: 500 });
  const alerts = recent.filter(e => !e.data.resolved);
  const restored = new Set();
  for (const e of alerts) {
    const source = String(e.data.kind ?? 'Alert');
    const text = String(e.data.text ?? '');
    const kind = classify(source, text, String(e.data.level));
    if (
      live.has(source) ||
      e.at <= now - (kind === 'activity' ? 7 * day : day)
    ) {
      continue;
    }
    const project = await alertProject(s, e);
    if (!alertVisible(scope, kind, project)) {
      continue;
    }
    const id = orchestratorOf(e);
    if (source === 'orchestrator.recovered') {
      restored.add(id);
    }
    if (source === 'orchestrator.stale') {
      if (restored.has(id)) {
        continue;
      }
      const resolved = await recovered(id, e.at, e.id);
      if (resolved) {
        restored.add(id);
        continue;
      }
    }
    rows.push(alertItem(e, { kind, source, text, project }));
  }
};

/**
 * @param {VespiaryEvent} event - Alert source
 * @param {{kind:string,source:string,text:string,project:Awaited<ReturnType<typeof alertProject>>}} fields - Classified alert
 */
const alertItem = (event, { kind, source, text, project }) => {
  const path = project
    ? `/jobs/${event.subjectId}`
    : (paths.get(kind) ?? '/logs');
  return {
    ...item(
      kind,
      String(event.id),
      [
        String(event.data.alertTitle ?? source),
        String(event.data.subjectTitle ?? text),
        event.at,
        path,
        severityOf(kind),
      ],
      'alert'
    ),
    activity: activityOf(kind, source),
    projectId: project?.id,
    projectName: project?.name,
  };
};

/**
 * @param {Pick<Scope,'person'|'projectIds'>} scope - Inbox reader
 * @param {string} kind - Notification category
 * @param {Awaited<ReturnType<typeof alertProject>>} project - Scope when known
 */
const alertVisible = (scope, kind, project) =>
  scope.person
    ? recipientsFor(
        {
          permission: `notifications.receive:${kind}`,
          resource: projectResource(project),
        },
        [scope.person]
      ).length > 0
    : scope.projectIds === null;

/**
 * Strip only the transport timestamp. The dashboard renders the stored
 * instant in the reader's locale, and keeps any reference in the message.
 * @param {Services} s - Live sources
 * @param {string} recipient - Signed-in person
 * @param {Item[]} rows - Scoped inbox
 * @param {ReturnType<typeof recoveries>} recovered - State lookup
 */
export const webNotices = async (s, recipient, rows, recovered) => {
  const posts = await s.webChat.notices(recipient);
  const restored = new Set();
  for (const post of posts) {
    const source = heading(post.text);
    const { kind, at } = post;
    if (source === 'orchestrator.recovered') {
      restored.add('main');
    }
    const [title, ...body] = post.text
      .trim()
      .replace(/\n+_(?:(ref [^\n]+) · )?\d{2}:\d{2} [^_\n]+_$/, '\n$1')
      .split('\n');
    const lines = [];
    for (const line of body) {
      const match = /^🧠 Orchestrator(?: ([\w-]+))? stale(?:$|:)/.exec(line);
      if (source === 'orchestrator.stale' || match) {
        const id = match?.[1] ?? 'main';
        const resolved = await recovered(id, at);
        if (restored.has(id) || resolved) {
          restored.add(id);
          continue;
        }
      }
      lines.push(line);
    }
    const detail = lines.join('\n').trim();
    if (!detail && body.length) {
      continue;
    }
    const notice = item(
      kind,
      String(post.id),
      [
        title || 'Notification',
        detail,
        at,
        paths.get(kind) ?? '/logs',
        severityOf(kind),
      ],
      'notice'
    );
    rows.push({
      ...notice,
      initiallyRead: post.read,
      activity: activityOf(kind, source),
    });
  }
};
