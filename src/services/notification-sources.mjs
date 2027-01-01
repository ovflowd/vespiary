import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { nodeHealth } from '#cluster/health.mjs';
import { DAY_MS } from '#core/constants.mjs';
import { scrubText } from '#core/scrub.mjs';
import { truncate } from '#core/text.mjs';
import { signingIdentityWarning } from '#executor/commit-signing.mjs';
import { orchestratorSpecs } from '#orchestrator/instances.mjs';
import { storeFilesProblem } from '#store/files-watch.mjs';
import { getReport } from '#updates/state.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import { LAST_RESTORE } from './constants.mjs';
import { remembered } from './logs/redaction.mjs';
import { pendingReviews } from './terms.mjs';

/** @import { Account } from './models.d.ts' */
/** @import { NodeInfo, Person, Services } from './types.d.ts' */
/** @typedef {{person?:Person,mayReview?:boolean,projectIds:string[]|null,personId?:string,recipientId?:string,owner:string,admin:boolean,hears?:(row:Item)=>boolean}} Scope */
/** @typedef {{key:string,kind:string,ci?:{project:string,name:string,sha?:string,url?:string,steps?:string[]},title:string,detail:string,at:number,path:string,severity:string,sourceNode?:{id:string,name:string},ref?:string,change?:string[],digest?:string,account?:Pick<Account,'authKind'|'provider'|'lastErrorClass'|'cooldownUntil'>,activity?:string,state?:string,failure?:{series:string,count:number},initiallyRead?:boolean,projectId?:string,projectName?:string,personId?:string,personName?:string,requestedBy?:string,requesterPersonId?:string,review?:{id:string,kind:string,name:string,version:string},update?:{node:{id:string,name:string},item:{id:string,label:string,latest:string|null}}}} Item */
const hour = 3600000;

/** Emoji that open a title, also inside bold or italic text. */
const OPENING_EMOJI =
  /^([*_]*)(?:(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}(?=[\uFE0F\s]))(?:\p{Emoji_Modifier}|\u200D|\uFE0E|\uFE0F)*\s*)+/u;

/** The row's icon already tells the kind, which chat messages do with an emoji.
 * One inside the title is part of what it says.
 * @param {string} title - Job title or first line of a message
 * @returns {string} The original title if normalization would leave it empty.
 */
const plainTitle = title =>
  title.trim().replace(OPENING_EMOJI, '$1').replaceAll(/\s+/g, ' ') || title;

/** Every inbox reads the same titles and details again. */
const shown = remembered(scrubText);

/**
 * Make a stable identity independent of presentation and polling time.
 * @param {string} kind - Source
 * @param {string} id - Occurrence
 * @param {[string,string,number,string,string?,string?]} fields - Title, detail, time, route, severity and approval reference
 * @param {string} [source] - Stable source for the key when the displayed kind changes
 * @returns {Item} Public fields
 */
export const item = (
  kind,
  id,
  [title, detail, at, path, severity = 'warning', ref],
  source = kind
) => ({
  key: createHash('sha256')
    .update(`${source}:${id}`)
    .digest('hex')
    .slice(0, 32),
  kind,
  title: truncate(shown(plainTitle(title), Infinity), 120),
  detail: shown(detail, kind === 'activity' ? 12000 : 200),
  at,
  path,
  severity,
  ref,
});

/**
 * Date live conditions from their first observation. Retire timestamps when
 * their source no longer reports them.
 * @param {Services['kv']} kv - Shared notification state
 * @param {string} source - Source with a complete snapshot of its conditions
 * @param {Item[]} current - Live conditions with stable keys
 * @param {Item[]} rows - Destination
 */
const dateLiveNotices = async (kv, source, current, rows) => {
  const namespace = 'notification-first-seen';
  /** @type {Record<string, number> | undefined} */
  const previous = await kv.get(namespace, source);
  const dated = current.map(row => ({
    ...row,
    at: previous?.[row.key] ?? row.at,
  }));
  const active = dated.length
    ? Object.fromEntries(dated.map(row => [row.key, row.at]))
    : undefined;
  if (!isDeepStrictEqual(previous, active)) {
    const saved = await kv.compareAndSet(namespace, source, previous, active);
    if (!saved) {
      // Use the timestamps recorded by the first observer.
      const observed = await kv.get(namespace, source);
      for (const row of dated) {
        row.at = observed?.[row.key] ?? row.at;
      }
    }
  }
  rows.push(...dated);
};

/**
 * Ignore sleeping file-only nodes and prefer a stale heartbeat over a tunnel alert.
 * @param {Services} s - Live sources
 * @param {NodeInfo} node - Cluster member
 * @param {number} now - Clock
 * @param {Item[]} rows - Destination
 * @returns {Promise<void>}
 */
const nodeNotices = async (s, node, now, rows) => {
  const health = nodeHealth(node, now);
  if (health === 'online' && node.role === 'satellite') {
    const event = await s.eventsLog.latest('node.tunnel', {
      subjectId: node.id,
    });
    if (event?.data.state === 'down') {
      rows.push(
        item('node', String(event.id), [
          node.name,
          'Tunnel disconnected',
          event.at,
          '/nodes',
          'critical',
        ])
      );
    }
  }
  if (health === 'stale') {
    rows.push(
      item('node', node.id + node.lastSeenAt, [
        node.name,
        'Heartbeat overdue',
        node.lastSeenAt,
        '/nodes',
        'critical',
      ])
    );
  }
};

/**
 * Read fleet conditions only for unrestricted callers.
 * @param {Services} s - Live sources
 * @param {number} now - Clock
 * @param {Item[]} rows - Destination
 * @returns {Promise<void>}
 */
export const fleet = async (s, now, rows) => {
  const nodes = await s.nodes.list();
  for (const node of nodes.slice(0, 100)) {
    await nodeNotices(s, node, now, rows);
    const report = await getReport(s, node.id);
    if (!report) {
      continue;
    }
    for (const part of report.items) {
      const id = `${node.id}:${part.id}`;
      if (part.state === 'outdated') {
        const notice = item('update', id + part.latest, [
          part.label,
          `${node.name} · ${part.installed} → ${part.latest}`,
          report.checkedAt,
          '/updates',
          'info',
        ]);
        rows.push(notice);
      }
      for (const advisory of part.advisories ?? []) {
        rows.push({
          sourceNode: { id: node.id, name: scrubText(node.name, 120) },
          ...item('security', id + advisory.id, [
            advisory.id,
            `${node.name} · ${part.label} ${part.installed}`,
            report.checkedAt,
            '/updates',
            'critical',
          ]),
        });
      }
    }
    for (const pkg of report.system?.packages ?? []) {
      rows.push(
        item('update', node.id + pkg.name + pkg.candidate, [
          pkg.name,
          `${node.name} · ${pkg.installed} → ${pkg.candidate}`,
          report.checkedAt,
          '/updates',
          'info',
        ])
      );
    }
  }
};

/** How long before a token ends its person is told. */
const TOKEN_NOTICE_MS = 7 * DAY_MS;

/**
 * Tells somebody that a token of theirs ends within a week. One made for no
 * longer than that is no surprise.
 * @param {Services} s - Live sources
 * @param {string} personId - Whose tokens
 * @param {number} now - Clock
 * @param {Item[]} rows - Destination
 * @returns {Promise<void>}
 */
export const tokenNotices = async (s, personId, now, rows) => {
  const tokens = await s.tokens.list({ personId });
  for (const { id, label, createdAt, expiresAt } of tokens) {
    if (expiresAt === null || expiresAt <= now) {
      continue;
    }
    const due = expiresAt - TOKEN_NOTICE_MS;
    if (createdAt < due && due <= now) {
      const day = new Date(expiresAt).toISOString().slice(0, 10);
      rows.push(
        item('security', id, [
          `Your token “${scrubText(label, 120)}” ends on ${day}`,
          'What uses it stops working then. Make a new one before.',
          due,
          '/profile/tokens',
          'warning',
        ])
      );
    }
  }
};
/**
 * Check the current account and quota signals.
 * @param {Services} s - Live sources
 * @param {number} now - Clock
 * @param {Item[]} rows - Destination
 * @returns {Promise<void>}
 */
export const accountNotices = async (s, now, rows) => {
  const settings = await s.settings.get('orchestrator');
  for (const spec of orchestratorSpecs(settings).filter(o => o.enabled)) {
    const event = await s.eventsLog.orchestratorState(spec.id);
    if (
      event &&
      ['needs_login', 'needs_setup', 'failed'].includes(
        String(event.data.state)
      )
    ) {
      rows.push(
        item('account', String(event.id), [
          spec.id,
          String(event.data.state).replaceAll('_', ' '),
          event.at,
          '/orchestrator',
          'critical',
        ])
      );
    }
  }
  const accounts = await s.accounts.list();
  for (const a of accounts) {
    if (a.enabled && a.lastError) {
      rows.push({
        ...item('account', a.id + a.lastErrorAt, [
          a.label,
          `${a.provider} needs attention`,
          a.lastErrorAt ?? a.createdAt,
          '/accounts',
          'critical',
        ]),
        account: {
          provider: a.provider,
          authKind: a.authKind,
          lastErrorClass: a.lastErrorClass,
          cooldownUntil: a.cooldownUntil,
        },
      });
    }
  }
  await usageNotices(s, now, rows);
};

/**
 * Surface high use only while a window is active.
 * @param {Services} s - Live sources
 * @param {number} now - Clock
 * @param {Item[]} rows - Destination
 * @returns {Promise<void>}
 */
const usageNotices = async (s, now, rows) => {
  const usage = await s.usageWindows.list();
  for (const u of usage) {
    for (const w of u.windows) {
      const stale = now - w.observedAt > 24 * hour;
      if (
        stale ||
        ((w.usedPercent ?? 0) >= 90 && (w.resetsAt ?? Infinity) > now)
      ) {
        rows.push({
          ...item(
            'activity',
            [u.provider, u.accountId, w.kind, w.resetsAt, stale].join(':'),
            [
              u.label ?? u.provider,
              w.kind + (stale ? ' · stale usage' : ` · ${w.usedPercent}% used`),
              w.observedAt,
              '/usage',
              'info',
            ],
            'usage'
          ),
          activity: 'usage',
        });
      }
    }
  }
};
/**
 * Tells owners for a week how a restore from the dashboard ended.
 * @param {Services} s - Live sources
 * @param {number} now - Clock
 * @param {Item[]} rows - Destination
 * @returns {Promise<void>}
 */
const restoreNotice = async (s, now, rows) => {
  const restore = await s.kv.get(LAST_RESTORE.namespace, LAST_RESTORE.key);

  if (!restore || restore.at <= now - 7 * 24 * hour) {
    return;
  }

  rows.push(
    item('store', `restore-${restore.at}`, [
      restore.ok ? 'Database restored from a backup' : 'Restore failed',
      restore.ok
        ? 'Everyone signs in again. Jobs and merge queues wait for you.'
        : `The database is as it was: ${restore.error}`,
      restore.at,
      '/logs',
      restore.ok ? 'warning' : 'critical',
    ])
  );
};

/**
 * Store file diagnostics are for administrators.
 * @param {Services} s - Live sources
 * @param {Scope} scope - Caller
 * @param {number} now - Clock
 * @param {Item[]} rows - Destination
 * @returns {Promise<void>}
 */
export const storeNotices = async (s, scope, now, rows) => {
  if (scope.admin) {
    await restoreNotice(s, now, rows);
    const failed = s.backup.failedAt;
    if (failed !== null) {
      rows.push(
        item('store', String(failed), [
          'Backup failed',
          'The last store copy failed. Retry the backup.',
          failed,
          '/logs',
          'critical',
        ])
      );
    }
    const executor = await s.settings.entry('executor');
    const warning = signingIdentityWarning(executor.value);
    if (warning) {
      rows.push(
        item('doctor', 'signing', [
          'Check commit signing',
          warning,
          executor.updatedAt ?? now,
          '/settings/executor',
        ])
      );
    }
    const files = await s.health.files();
    const problem = files && storeFilesProblem(files);
    const live = problem
      ? [
          item('store', problem.level, [
            'Check store files',
            problem.level === 'fail'
              ? 'Deleted database files'
              : 'Unlocked database files',
            now,
            '/logs',
            problem.level === 'fail' ? 'critical' : 'warning',
          ]),
        ]
      : [];
    await dateLiveNotices(s.kv, 'store', live, rows);
  }
};

/**
 * Tells owners that an upgrade let approvals be answered in private messages.
 * Turned off since, it is old news, also when somebody turns it on again.
 * @param {Services} s - Live sources
 * @param {number} now - Clock
 * @param {Item[]} rows - Destination
 */
export const approvalsInDmNotice = async (s, now, rows) => {
  const at = await s.kv.get('doctor', 'approvalsInDm');
  if (!at || at <= now - 30 * 24 * hour) {
    return;
  }
  const { approvals } = await s.settings.get('messaging');
  if (!approvals.inDm) {
    await s.kv.delete('doctor', 'approvalsInDm');
    return;
  }
  rows.push(
    item('doctor', 'approvalsInDm', [
      'Approvals can now be answered in private messages',
      'Since 0.3.0 for people who may approve, only from their own linked chat account.',
      at,
      '/settings/messaging/approvals',
      'info',
    ])
  );
};

/**
 * The receipt is shared by every owner. Never copy a challenge into an inbox.
 * @param {Services} services - Integration store
 * @param {number} now - Snapshot time
 * @param {Item[]} rows - Inbox
 */
export const termsNotices = async (services, now, rows) => {
  const pending = await pendingReviews(services);
  const live = pending.map(review => {
    const { id, kind, name, version } = review;
    const provider = TERMS[kind].name;
    const reason = id.startsWith('agent:')
      ? ` · Review before running jobs with ${provider}`
      : '';
    const notice = item('terms', JSON.stringify([id, kind, version]), [
      `Review ${provider} terms`,
      `${name} · Terms version ${version}${reason}`,
      now,
      id.startsWith('runner:')
        ? '/integrations/runners'
        : '/integrations/installed',
    ]);
    notice.review = { ...review, name: scrubText(name, 120) };
    return notice;
  });
  await dateLiveNotices(services.kv, 'terms', live, rows);
};
