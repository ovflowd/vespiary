import { fromJson, sqlList } from './utils.mjs';

/** @import {VespiaryEvent} from '#core/types.d.ts' */

const titles = new Map([
  ['node.stale', 'Node stopped responding'],
  ['node.recovered', 'Node recovered'],
  ['executor.provider_exhausted', 'All provider accounts at usage limit'],
  ['executor.provider_available', 'Provider capacity restored'],
  ['orchestrator.usage_limited', 'Orchestrator paused at usage limit'],
  ['orchestrator.usage_restored', 'Orchestrator is working again'],
  ['security', 'Security warning'],
]);

const screenStates = new Map([
  ['orchestrator.stale', 'stale'],
  ['orchestrator.needs_login', 'needs_login'],
  ['orchestrator.needs_setup', 'needs_setup'],
]);

const recoveries = new Map([
  ['node.recovered', 'node.stale'],
  ['executor.provider_available', 'executor.provider_exhausted'],
  ['orchestrator.usage_restored', 'orchestrator.usage_limited'],
  ['orchestrator.prompt_cleared', 'orchestrator.prompt'],
  ['disk.normal', 'disk'],
  ['usage.normal', 'usage.high'],
  ['capacity.normal', 'capacity.memory'],
  ['daemon.normal', 'daemon.slow'],
  ['queue.recovered', 'queue.stalled'],
]);

/** Keep legacy diagnostics out of human-facing labels.
 * @param {unknown} value - Producer message */
const readable = value =>
  String(value ?? '')
    .replaceAll(/\b[a-z]+_[a-z0-9]{20,}\b/gi, '')
    .replaceAll(/\b[\da-f]{40,64}\b/gi, sha => sha.slice(0, 7))
    .replace(/^Job\s*:\s*/, '')
    .trim();

const levels = new Map([
  ['error', 'critical'],
  ['info', 'info'],
]);

/** @param {unknown} level - Log level
 * @param {boolean} recovered - Recovery event */
function severityOf(level, recovered) {
  return recovered ? 'success' : (levels.get(String(level)) ?? 'warning');
}

/** @param {string} kind - Alert family
 * @param {string|undefined} subject - Target
 * @param {unknown} severity - Display level */
function actionOf(kind, subject, severity) {
  if (kind === 'orchestrator.stale') {
    return 'Wake';
  }
  if (subject === 'job' && severity !== 'success') {
    return 'Open job';
  }
  return severity === 'critical' || severity === 'warning' ? 'Open log' : null;
}

/** @param {string} kind - Producer
 * @param {string} message - Legacy description */
function titleOf(kind, message) {
  return (
    titles.get(kind) ??
    (message.length <= 110 && message ? message : kind.replaceAll(/[._]/g, ' '))
  );
}

/** Normalize before persistence so bus and history consumers see the same fields.
 * @param {import('./types.d.ts').Subject|null} subject - Event reference
 * @param {Record<string,unknown>} data - Producer fields */
export function structuredAlert(subject, data) {
  const kind = String(data.kind ?? 'general');
  const recovered = recoveries.get(kind);
  const severity = data.severity ?? severityOf(data.level, Boolean(recovered));
  const ref = data.orchestratorId ?? subject?.id ?? '';
  const message = readable(data.text);
  const title = data.alertTitle ?? titleOf(kind, message);
  const action = data.cta ?? actionOf(kind, subject?.kind, severity);
  return {
    ...data,
    kind,
    severity,
    alertTitle: title,
    cta: action,
    count: 1,
    details: data.details ?? { message: message === title ? '' : message },
    dedupeKey: JSON.stringify([
      kind,
      ref,
      data.accountId,
      severity,
      data.status ??
        (kind === 'disk' || kind === 'orchestrator.stale' ? kind : title),
    ]),
    ...(recovered ? { resolves: recovered } : {}),
  };
}

/** Compare review alerts with the current series, even after a browser restart.
 * @param {import('./types.d.ts').ServiceDeps} deps - Services
 * @param {VespiaryEvent[]} events - Newest first
 * @param {(id:string)=>Promise<VespiaryEvent|null>} loadState - Watchdog state */
export async function currentAlerts({ store, clock }, events, loadState) {
  const now = clock.now();
  for (const { data } of events) {
    if (typeof data.expiresAt === 'number' && data.expiresAt <= now) {
      data.resolved = true;
    }
  }
  const screens = events.filter(e => screenStates.has(String(e.data.kind)));
  for (const [id, pending] of Map.groupBy(screens, e =>
    String(e.data.orchestratorId ?? 'main')
  )) {
    const state = await loadState(id);
    for (const event of pending) {
      if (
        state &&
        state.id > event.id &&
        state.data.state !== screenStates.get(String(event.data.kind))
      ) {
        event.data.resolved = true;
      }
    }
  }
  return resolveSubjects(store, events);
}
/** @param {import('./types.d.ts').ServiceDeps['store']} store - Event store
 * @param {VespiaryEvent[]} events - Newest first */
async function resolveSubjects(store, events) {
  const ids = [
    ...new Set(
      events.flatMap(e =>
        e.subjectKind === 'job' && e.subjectId ? [e.subjectId] : []
      )
    ),
  ];
  if (ids.length) {
    const rows = await store.all(
      `SELECT id,title,state,review_status,review_data,metadata FROM jobs WHERE id IN ${sqlList(ids)}`,
      ids
    );
    const jobs = new Map(rows.map(row => [row.id, row]));
    for (const e of events) {
      if (e.subjectKind !== 'job') {
        continue;
      }
      const job = jobs.get(e.subjectId);
      const d = e.data;
      if (job) {
        d.subjectTitle = job.title;
      }
      if (!job || obsolete(job, d)) {
        d.resolved = true;
      }
    }
  }
  const recovered = new Set();
  for (const e of events) {
    const d = e.data;
    const ref = d.accountId ?? d.orchestratorId ?? e.subjectId;
    if (recovered.has(JSON.stringify([d.kind, d.workId ?? ref]))) {
      d.resolved = true;
    }
    // A refreshed reset replaces the previous account-wide estimate.
    if (d.kind === 'usage.high') {
      recovered.add(JSON.stringify([d.kind, ref]));
    }
    if (d.resolves) {
      recovered.add(JSON.stringify([d.resolves, ref]));
    }
  }
  return events;
}

/** @param {import('#store/types.d.ts').Row} job - Current job
 * @param {Record<string,unknown>} d - Original alert
 */
function obsolete(job, d) {
  if (d.kind === 'review.autopilot') {
    const series = fromJson(job.review_data, {});
    return (
      job.review_status !== d.status ||
      (d.status === 'approved' && series.approvedSha !== d.sha) ||
      (d.status === 'needs owner' && series.approvalId !== d.approvalId)
    );
  }
  if (d.kind === 'branch.unsaved') {
    return fromJson(job.metadata, {}).pushed === true;
  }
  return (
    d.transient === true &&
    ['succeeded', 'failed', 'cancelled'].includes(job.state)
  );
}

/** Count occurrences by the same identity across delivery channels.
 * @param {VespiaryEvent[]} events - Newest first */
export function countedAlerts(events) {
  const groups = Map.groupBy(events, e => e.data.dedupeKey ?? e.id);
  return Array.from(groups.values(), rows => ({
    ...rows[0],
    data: Object.assign({}, rows[0].data, { count: rows.length }),
  }));
}
