import { createHash } from 'node:crypto';

import { nodeHealth } from '#cluster/health.mjs';
import { scrubText } from '#core/scrub.mjs';
import { signingIdentityWarning } from '#executor/commit-signing.mjs';
import { orchestratorSpecs } from '#orchestrator/instances.mjs';
import { storeFilesProblem } from '#store/files-watch.mjs';
import { getReport } from '#updates/state.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import { countedAlerts } from './alerts.mjs';
import { pendingReviews } from './terms.mjs';

/** @import {Services} from './types.d.ts' */
/** @typedef {{projectIds:string[]|null,recipientId?:string,personId?:string,owner:string,admin:boolean,mayReview?:boolean}} Scope */
/** @typedef {{key:string,kind:string,title:string,detail:string,at:number,path:string,severity:string,account?:Pick<import('./models.d.ts').Account,'authKind'|'provider'|'lastErrorClass'|'cooldownUntil'>,ref?:string,requestedBy?:string,requesterPersonId?:string,projectId?:string,review?:{id:string,kind:string,name:string,version:string},update?:{node:{id:string,name:string},item:{id:string,label:string,latest:string|null}}}} Item */
const hour = 3600000;
/**
 * Make a stable identity independent of presentation and polling time.
 * @param {string} kind - Source
 * @param {string} id - Occurrence
 * @param {[string,string,number,string,string?,string?]} fields - Title, detail, time, route, severity and approval reference
 * @returns {Item} Public fields
 */
export const item = (
  kind,
  id,
  [title, detail, at, path, severity = 'warning', ref]
) => ({
  key: createHash('sha256').update(`${kind}:${id}`).digest('hex').slice(0, 32),
  kind,
  title: scrubText(title, kind === 'notice' ? Infinity : 200),
  detail: scrubText(detail, kind === 'notice' ? Infinity : 200),
  at,
  path,
  severity,
  ref,
});

/**
 * Ignore sleeping file-only nodes and prefer a stale heartbeat over a tunnel alert.
 * @param {Services} s - Live sources
 * @param {import('./types.d.ts').NodeInfo} node - Cluster member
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
        ]);
        if (part.applicable && !part.restartPending) {
          notice.update = {
            node: { id: node.id, name: scrubText(node.name, 120) },
            item: { id: part.id, label: notice.title, latest: part.latest },
          };
        }
        rows.push(notice);
      }
      for (const advisory of part.advisories ?? []) {
        rows.push(
          item('security', id + advisory.id, [
            advisory.id,
            `${node.name} · ${part.label} ${part.installed}`,
            report.checkedAt,
            '/updates',
            'critical',
          ])
        );
      }
    }
    for (const pkg of report.system?.packages ?? []) {
      rows.push(
        item('update', node.id + pkg.name + pkg.candidate, [
          pkg.name,
          `${node.name} · ${pkg.installed} → ${pkg.candidate}`,
          report.checkedAt,
          '/updates',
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
        account: {
          authKind: a.authKind,
          provider: a.provider,
          lastErrorClass: a.lastErrorClass,
          cooldownUntil: a.cooldownUntil,
        },
        ...item('account', a.id + a.lastErrorAt, [
          a.label,
          `${a.provider} needs attention`,
          a.lastErrorAt ?? a.createdAt,
          '/accounts',
          'critical',
        ]),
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
        rows.push(
          item(
            'usage',
            [u.provider, u.accountId, w.kind, w.resetsAt, stale].join(':'),
            [
              u.label ?? u.provider,
              w.kind + (stale ? ' · stale usage' : ` · ${w.usedPercent}% used`),
              w.observedAt,
              '/usage',
            ]
          )
        );
      }
    }
  }
};
/**
 * Limit event-only notices to a day.
 * @param {Services} s - Live sources
 * @param {number} now - Clock
 * @param {Item[]} rows - Destination
 * @returns {Promise<void>}
 */
export const alertNotices = async (s, now, rows) => {
  const alerts = await s.eventsLog.recent({ types: ['alert'], limit: 50 });
  const current = alerts.filter(
    e => !e.data.resolved && e.at > now - 24 * hour
  );
  for (const e of countedAlerts(current)) {
    const suffix = e.data.count > 1 ? ` ×${e.data.count}` : '';
    if (
      ![
        'usage.high',
        'usage.normal',
        'node.stale',
        'request.blocker',
        'request.stale',
        'updates.security',
        'orchestrator.needs_login',
        'orchestrator.needs_setup',
      ].includes(String(e.data.kind))
    ) {
      rows.push(
        item('alert', String(e.id), [
          `${e.data.alertTitle ?? e.data.kind ?? 'Alert'}${suffix}`,
          String(e.data.subjectTitle ?? e.data.cta ?? ''),
          e.at,
          '/alerts',
          new Map([
            ['error', 'critical'],
            ['warn', 'warning'],
          ]).get(String(e.data.level)) ?? 'info',
        ])
      );
    }
  }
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
    if (problem) {
      rows.push(
        item('store', problem.level, [
          'Check store files',
          problem.level === 'fail'
            ? 'Deleted database files'
            : 'Unlocked database files',
          now,
          '/logs',
          problem.level === 'fail' ? 'critical' : 'warning',
        ])
      );
    }
  }
};

/**
 * The receipt is shared by every owner. Never copy a challenge into an inbox.
 * @param {Services} services - Integration store
 * @param {number} now - Snapshot time
 * @param {Item[]} rows - Inbox
 */
export const termsNotices = async (services, now, rows) => {
  const pending = await pendingReviews(services);
  for (const review of pending) {
    const { id, kind, name, version } = review;
    const provider = TERMS[kind].name;
    const reason = id.startsWith('agent:')
      ? ` · Review before running jobs with ${provider}`
      : '';
    const notice = item('terms', JSON.stringify([id, kind, version]), [
      `Review ${provider} terms`,
      `${name} · Terms version ${version}${reason}`,
      now,
      id.startsWith('runner:') ? '/integrations/runners' : '/integrations',
    ]);
    notice.review = { ...review, name: scrubText(name, 120) };
    rows.push(notice);
  }
};

/**
 * Include personal deliveries only in the dashboard, so a digest cannot
 * trigger another digest. Use the same work bound as other inbox sources.
 * @param {Services} s - Live sources
 * @param {Scope} scope - Caller
 * @param {Item[]} rows - Destination
 */
export const webNotices = async (s, { recipientId }, rows) => {
  if (!recipientId) {
    return;
  }
  let before;
  for (let page = 0; page < 50; page++) {
    const notices = await s.webChat.list(recipientId, {
      view: 'notifications',
      before,
      limit: 200,
    });
    for (const notice of notices) {
      const [title, ...body] = notice.text.split('\n');
      rows.push(
        item('notice', String(notice.id), [
          title || 'Notification',
          body.join('\n').trim(),
          notice.createdAt,
          '/',
          title?.startsWith('ℹ️ **') ? 'info' : 'warning',
        ])
      );
    }
    if (notices.length < 200) {
      break;
    }
    before = notices[0]?.id;
  }
};
