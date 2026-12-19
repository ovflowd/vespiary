import { orchestratorOf } from './events-log.mjs';
import { item } from './notification-sources.mjs';

/** @import {Services, WebChatMessageInput} from './types.d.ts' */
/** @import {Item} from './notification-sources.mjs' */

const day = 86400000;
const paths = new Map([
  ['ci', '/queue'],
  ['terms', '/integrations'],
  ['request', '/requests'],
  ['security', '/security'],
]);
const live = new Set([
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
    /^(?:progress|queue[. ]progress|job[. ](?:done|succeeded|progress)|usage\b.*|orchestrator\.(?:stale|recovered|usage_\w+))$/i.test(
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
    /^(?:orchestrator[. ](?:blocked|prompt|dialog|failed)|error|job\.failed)$/i.test(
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
 * Newest first lets an explicit recovery close only earlier episodes.
 * @param {Services} s - Live sources
 * @param {number} now - Clock
 * @param {Item[]} rows - Scoped inbox
 * @param {ReturnType<typeof recoveries>} recovered - State lookup
 */
export const alertNotices = async (s, now, rows, recovered) => {
  const alerts = await s.eventsLog.recent({ types: ['alert'], limit: 500 });
  const restored = new Set();
  for (const e of alerts) {
    const source = String(e.data.kind ?? 'Alert');
    const text = String(e.data.text ?? '');
    const kind = classify(source, text, String(e.data.level));
    if (live.has(source) || e.at <= now - (kind === 'activity' ? 7 : 1) * day) {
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
    const key = kind === 'alert' ? String(e.id) : `alert:${e.id}`;
    rows.push({
      ...item(kind, key, [
        source,
        text,
        e.at,
        paths.get(kind) ?? '/',
        severityOf(kind),
      ]),
      activity: activityOf(kind, source),
    });
  }
};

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
    const notice = item(kind, `notice:${post.id}`, [
      title || 'Notification',
      detail,
      at,
      paths.get(kind) ?? '/',
      severityOf(kind),
    ]);
    rows.push({
      ...notice,
      initiallyRead: post.read,
      activity: activityOf(kind, source),
    });
  }
};
