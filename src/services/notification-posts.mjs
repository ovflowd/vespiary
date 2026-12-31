import { projectResource, recipientsFor } from '#access/index.mjs';

import { orchestratorOf } from './events-log.mjs';
import { item, itemKey } from './notification-sources.mjs';

/** @import { Project, Services, WebChatMessageInput } from './types.d.ts' */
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
 * @returns {'request' | 'alert' | 'activity' | 'terms' | 'security' | 'ci'}
 * Inbox category, activity when nothing calls for attention.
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

/** @param {string} text - A web message as sent by formatMessage
 * @returns {string} First line without bold markers or the alert prefix. */
const heading = text =>
  text
    .split('\n', 1)[0]
    .replace(/^[^*]*\*\*(.+)\*\*$/, '$1')
    .replace(/^Alert: /, '');

/**
 * Conversation replies and digests have separate read state and must never
 * feed back into the inbox.
 * @param {WebChatMessageInput} input - One web delivery
 * @returns {ReturnType<typeof classify> | null} Category to post it under, or
 * null to keep it out of the inbox.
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
 * @param {string} source - Event name or heading
 * @returns {'queue' | 'orchestrator' | 'usage' | 'finished' | 'progress' |
 * 'status' | undefined} Sub-filter of an activity item; other kinds have none. */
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

/** @param {string} kind - Notification kind
 * @returns {'critical' | 'info' | 'warning'} How urgently the inbox marks this
 * category. */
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
 * @returns {(id: string, at: number, cursor?: number) => Promise<boolean |
 * undefined>} Lookup telling whether an orchestrator returned to work since
 * then.
 */
export const recoveries = s => {
  /** @type {Map<string,{at:number,id:number}> | undefined} */
  let latest;
  /**
   * @param {string} id - Orchestrator
   * @param {number} at - Delivery time
   * @param {number} [cursor] - Event order breaks ties within a millisecond
   * @returns {Promise<boolean | undefined>} Truthy when it worked, idled or
   * recovered afterwards.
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

/** @param {VespiaryEvent} event - Source event
 * @returns {string} Id of the event's job, empty for other subjects. */
const jobOf = event =>
  event.subjectKind === 'job' && event.subjectId ? event.subjectId : '';

/**
 * Resolve the projects of many alerts with two queries. A project whose stored
 * settings are invalid counts as unknown, like a removed one, so its alerts
 * reach only those who see the whole system.
 * @param {Services} services - Current jobs and projects
 * @param {VespiaryEvent[]} events - Source events
 * @returns {Promise<(event:VespiaryEvent)=>Project|null>} Project of an event
 */
export const alertProjects = async (services, events) => {
  const ids = new Set(events.map(jobOf).filter(Boolean));
  if (!ids.size) {
    return () => null;
  }
  const owners = await services.jobs.projectsOf([...ids]);
  const known = await services.projects.list();
  const projects = new Map(known.map(project => [project.id, project]));
  return event => projects.get(owners.get(jobOf(event)) ?? '') ?? null;
};

/**
 * @param {Services} services - Current jobs and projects
 * @param {VespiaryEvent} event - Source event
 * @returns {Promise<Project | null>} Project the alert concerns, if one can be
 * found.
 */
export const alertProject = async (services, event) => {
  const projectOf = await alertProjects(services, [event]);
  return projectOf(event);
};

/**
 * @param {Services} services - Current jobs and projects
 * @param {VespiaryEvent} event - Alert being read
 * @param {NonNullable<Scope['person']>} person - Current caller
 * @returns {Promise<boolean>} Whether this person is allowed to receive the
 * alert.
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

const ALERT_WINDOW = 500;

/**
 * @param {VespiaryEvent[]} events - Alert events, newest first
 * @param {number} now - Clock
 * @param {ReadonlySet<string>} [keep] - Notices retained for a digest
 * @returns {{event:VespiaryEvent,source:string,text:string,kind:string,recoveryOnly:boolean}[]} Alerts still eligible for visibility checks
 */
const recentAlerts = (events, now, keep) =>
  events.flatMap((event, index) => {
    const source = String(event.data.kind ?? 'Alert');
    if (event.data.resolved || live.has(source)) {
      return [];
    }
    const text = String(event.data.text ?? '');
    const kind = classify(source, text, String(event.data.level));
    const age = kind === 'activity' ? 7 * day : day;
    const retained = keep?.has(itemKey('alert', String(event.id)));
    const recoveryOnly = index >= ALERT_WINDOW && !retained;
    return recoveryOnly || retained || event.at > now - age
      ? [{ event, source, text, kind, recoveryOnly }]
      : [];
  });

/**
 * Keep the recent inbox bounded while recovering queued occurrences by key.
 * Include intervening recovery events so an old stale alert stays resolved.
 * @param {Services['eventsLog']} log - Current event log
 * @param {Record<string,number>} [pending] - Queued occurrences by time
 * @returns {Promise<VespiaryEvent[]>} Recent and queued alerts in event order
 */
const alertEvents = async (log, pending) => {
  const query = { types: ['alert'], limit: ALERT_WINDOW };
  let page = await log.recent(query);
  const events = [...page];
  const since = Object.values(pending ?? {}).reduce(
    (first, at) => Math.min(first, at),
    Infinity
  );
  while (page.length === query.limit && Number.isFinite(since)) {
    page = await log.recent({ ...query, before: page.at(-1)?.id, since });
    for (const event of page) {
      if (
        event.data.kind === 'orchestrator.recovered' ||
        Object.hasOwn(pending ?? {}, itemKey('alert', String(event.id)))
      ) {
        events.push(event);
      }
    }
  }
  return events;
};

/**
 * Newest first lets an explicit recovery close only earlier episodes.
 * @param {Services} s - Live sources
 * @param {number} now - Clock
 * @param {Item[]} rows - Scoped inbox
 * @param {{ recovered: ReturnType<typeof recoveries>, scope: Scope, keep?: ReadonlySet<string>, pending?: Record<string,number> }} options - Current visibility and retained occurrences
 */
export const alertNotices = async (
  s,
  now,
  rows,
  { recovered, scope, keep, pending }
) => {
  const recent = await alertEvents(s.eventsLog, pending);
  const alerts = recentAlerts(recent, now, keep);
  const projectOf = await alertProjects(
    s,
    alerts.map(alert => alert.event)
  );
  const restored = new Set();
  for (const { event: e, source, text, kind, recoveryOnly } of alerts) {
    const project = projectOf(e);
    if (!alertVisible(scope, kind, project)) {
      continue;
    }
    const id = orchestratorOf(e);
    if (source === 'orchestrator.recovered') {
      restored.add(id);
      if (recoveryOnly) {
        continue;
      }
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
 * @returns {Item} The inbox entry, linking to the job when the project is
 * known.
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
 * @returns {boolean} Whether this reader may see it.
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
 * Strip the transport timestamp and lines from recovered episodes.
 * @param {{text:string,at:number}} post - Stored post
 * @param {string} source - Post heading
 * @param {Set<string>} restored - Recoveries seen after the post
 * @param {ReturnType<typeof recoveries>} recovered - State lookup
 * @returns {Promise<{title:string,detail:string}|null>} Current post content
 */
const webNoticeContent = async ({ text, at }, source, restored, recovered) => {
  const [title, ...body] = text
    .trim()
    .replace(/\n+_(?:(ref [^\n]+) · )?\d{2}:\d{2} [^_\n]+_$/, '\n$1')
    .split('\n');
  const lines = [];
  for (const line of body) {
    // The line may stand behind the emoji of its category, or an older one.
    const match =
      /^(?:[^\p{L}\p{N}\s]+ )?Orchestrator(?: ([\w-]+))? stale(?:$|:)/u.exec(
        line
      );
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
    return null;
  }
  return { title, detail };
};

/**
 * Strip only the transport timestamp. The dashboard renders the stored
 * instant in the reader's locale, and keeps any reference in the message.
 * @param {Services} s - Live sources
 * @param {string} recipient - Signed-in person
 * @param {Item[]} rows - Scoped inbox
 * @param {{recovered:ReturnType<typeof recoveries>,pending?:Record<string,number>}} options - Recovery lookup and retained occurrences
 */
export const webNotices = async (
  s,
  recipient,
  rows,
  { recovered, pending = {} }
) => {
  const posts = await s.webChat.notices(recipient, pending);
  const restored = new Set();
  for (const post of posts) {
    const source = heading(post.text);
    const { kind, at } = post;
    if (source === 'orchestrator.recovered') {
      restored.add('main');
    }
    if (
      post.outsideWindow &&
      !Object.hasOwn(pending, itemKey('notice', String(post.id)))
    ) {
      continue;
    }
    const content = await webNoticeContent(post, source, restored, recovered);
    if (!content) {
      continue;
    }
    const { title, detail } = content;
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
