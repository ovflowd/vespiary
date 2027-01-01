import { MAIN_ORCHESTRATOR } from '#config/sections/agents.mjs';
import { DAY_MS, HOUR_MS, MINUTE_MS } from '#core/constants.mjs';
import { fromJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import {
  loopOutcome,
  readRecoveryReviews,
  reviewAlertWork,
} from './alert-review.mjs';
import { isNotice, screenStates } from './alerts.mjs';

/** @import {VespiaryEvent} from '#core/types.d.ts' */
/** @import {Row} from '#store/types.d.ts' */
/** @import { ServiceDeps, Subject } from './types.d.ts' */

/**
 * @typedef {{id:number,at:number,kind:string|null,ref:string|null,reason:string|null,data:Record<string,any>}} StoredAlert
 * An alert the daemon still checks, `kind` and `ref` naming its subject
 * @typedef {{id:number,orchestrator:string,state:string}} StateChange
 * @typedef {{subjects:Map<string,Map<string,Row>>,reviews:Map<string,Row[]>,states:StateChange[],now:number}} Current
 * @typedef {{reason:string|null,final:boolean,silent:boolean,ids:number[]}} Verdict
 */

const JOB_STALE_MS = 30 * MINUTE_MS;
const EXPIRES_MS = 7 * DAY_MS;
const BATCH = 500;
const STATES_READ = 500;

const RECOVERED = 'Orchestrator recovered';

/** The `alerts` filters of the newest events. */
export const ALERT_VIEWS = {
  open: "type = 'alert' AND alert_closed_at IS NULL AND alert_reason IS NULL",
  history:
    "type = 'alert' AND (alert_closed_at IS NOT NULL OR alert_reason IS NOT NULL)",
};

/** What an alert's subject has to say about it, by the kind of subject. */
const SUBJECTS = Object.entries({
  job: 'SELECT id, project_id, state, metadata, review_status, review_data FROM jobs',
  request: 'SELECT id, waiting_on FROM requests',
  node: 'SELECT id, started_at FROM nodes',
  runner: 'SELECT id FROM runner_pools',
  project: 'SELECT id FROM projects',
  'file-remote': 'SELECT id, host_key FROM file_remotes',
});

/** What a satellite works on without having it in its own store. */
const ELSEWHERE = new Set(['job', 'request']);

/** Problems an orchestrator is past once it works again, or is stopped. */
const passing = new Set([
  'orchestrator.blocked',
  'orchestrator.dialog',
  'orchestrator.nudge_pending',
  'orchestrator.prompt',
]);

/** Each of these names the whole problem, so a newer one replaces the last. */
const replaced = new Set([
  'orchestrator.moved',
  'updates.security',
  'usage.high',
]);

/**
 * Joins them into one comparable key.
 *
 * @param {...unknown} parts - Alert kind and what it is about
 * @returns {string} The key
 */
const keyOf = (...parts) => JSON.stringify(parts);

/**
 * Names the account, orchestrator or other thing an alert is about.
 *
 * @param {StoredAlert} alert - Any alert
 * @returns {string | null | undefined} The id, or whatever the alert points at
 */
const refOf = ({ data, ref }) => data.accountId ?? data.orchestratorId ?? ref;

/**
 * The rows the alerts are about, by kind and id.
 * @param {ServiceDeps['store']} store - Current data
 * @param {StoredAlert[]} alerts - Alerts to check
 * @param {boolean} satellite - Whether the primary keeps the jobs
 * @returns {Promise<Map<string, Map<string, Row>>>} Rows by kind and id
 */
const readSubjects = async (store, alerts, satellite) => {
  /** @type {Map<string,Map<string,Row>>} */
  const subjects = new Map();
  for (const [kind, select] of SUBJECTS) {
    if (satellite && ELSEWHERE.has(kind)) {
      continue;
    }
    const refs = alerts.flatMap(a =>
      a.kind === kind ? [a.ref, ...reviewAlertWork(a)] : []
    );
    const ids = [...new Set(refs)];
    /** @type {Row[]} */
    let rows = [];
    if (ids.length) {
      rows = await store.all(`${select} WHERE id IN ${sqlList(ids)}`, ids);
    }
    subjects.set(kind, new Map(rows.map(row => [row.id, row])));
  }
  return subjects;
};

/**
 * The newest state changes, when an alert depends on them.
 * @param {ServiceDeps['store']} store - Event log
 * @param {StoredAlert[]} alerts - Alerts to check
 * @returns {Promise<StateChange[]>} Newest first
 */
const readStates = async (store, alerts) => {
  if (
    !alerts.some(({ data }) =>
      [screenStates, passing].some(kinds => kinds.has(data.kind))
    )
  ) {
    return [];
  }
  const rows = await store.all(
    "SELECT id, data FROM events WHERE type = 'orchestrator.state' ORDER BY id DESC LIMIT ?",
    [STATES_READ]
  );
  return rows.map(row => {
    const { orchestratorId, state } = fromJson(row.data, {});
    return {
      id: Number(row.id),
      orchestrator: orchestratorId ?? MAIN_ORCHESTRATOR,
      state,
    };
  });
};

/**
 * Ends a screen or liveness alert once a later state shows recovery.
 *
 * @param {StoredAlert} alert - Orchestrator alert
 * @param {StateChange[]} states - Newest first
 * @returns {string | null} The resolution, or null while the alert stands
 */
const orchestratorOutcome = ({ id, data }, states) => {
  const own = states.filter(
    change =>
      change.id > id &&
      change.orchestrator === (data.orchestratorId ?? MAIN_ORCHESTRATOR)
  );
  const screen = screenStates.get(data.kind);
  const over = screen
    ? own.length > 0 && own[0].state !== screen
    : passing.has(data.kind) &&
      own.some(({ state }) => ['working', 'stopped'].includes(state));
  return over ? RECOVERED : null;
};

/**
 * Says why an alert about a job no longer applies.
 *
 * @param {Row} job - Current job
 * @param {StoredAlert} alert - Alert about it
 * @param {Current} current - Current jobs and completed manual reviews
 * @returns {string | null} The resolution, or null while it applies
 */
const jobOutcome = (job, alert, current) => {
  const { data } = alert;
  if (data.kind === 'review.autopilot') {
    return loopOutcome(job, alert, current);
  }
  if (data.kind === 'branch.unsaved') {
    return fromJson(job.metadata, {}).pushed === true ? 'Branch saved' : null;
  }
  if (data.kind === 'branch.conflict') {
    // The review loop continued in another job, which merges the target.
    const { workId = job.id } = fromJson(job.review_data, {});
    return workId === job.id ? null : 'Review moved on';
  }
  return data.transient === true &&
    ['succeeded', 'failed', 'cancelled'].includes(job.state)
    ? 'Job finished'
    : null;
};

/**
 * A remote that moved to another server waits for its first pin.
 * @param {Row} remote - Current file remote
 * @param {number} at - When its key did not match
 * @returns {boolean} Whether the key was pinned after that
 */
const pinnedSince = (remote, at) => {
  const key = fromJson(remote.host_key, null);
  return !key || key.pinnedAt > at;
};

/**
 * Checks the current row an alert is about.
 *
 * @param {StoredAlert} alert - Alert to check
 * @param {Current} current - Rows by kind and id
 * @returns {string | null} The resolution, or null while the alert stands
 */
const subjectOutcome = (alert, current) => {
  const { at, kind, ref, data } = alert;
  const rows = current.subjects.get(String(kind));
  // A login alert names its node by name, which is no row's id.
  if (!rows || data.kind === 'merge.login') {
    return null;
  }
  const row = rows.get(String(ref));
  if (!row) {
    return 'No longer exists';
  }
  switch (kind) {
    case 'job':
      return jobOutcome(row, alert, current);
    case 'request':
      return row.waiting_on === 'human' ? null : 'No longer needs an answer';
    case 'file-remote':
      return pinnedSince(row, at) ? 'Host key pinned again' : null;
    // A daemon checks these at every start and raises what is still wrong.
    case 'node':
      return [
        'agent_unit',
        'chat_key',
        'executor.git_sandbox',
        'executor.launch',
        'git_version',
        'home',
        'hooks',
        'master_key',
        'merge.older_member',
      ].includes(data.kind) && Number(row.started_at) > at
        ? 'Checked again at start'
        : null;
    default:
      return null;
  }
};

/**
 * Why an alert is over: something ended it, what it is about changed, or it
 * got too old.
 * @param {StoredAlert} alert - Alert to check
 * @param {Map<string,string>} ended - What newer alerts ended
 * @param {Current} current - What the alerts are about
 * @returns {string | null} The reason, or null while it is open
 */
const reasonOf = (alert, ended, current) => {
  const { at, data } = alert;
  const { states, now } = current;
  const known =
    ended.get(keyOf(data.kind, data.workId ?? refOf(alert))) ??
    orchestratorOutcome(alert, states) ??
    subjectOutcome(alert, current);
  if (known) {
    return known;
  }
  if (data.expiresAt) {
    return data.expiresAt > now ? null : 'Reset time passed';
  }
  return at > now - EXPIRES_MS ? null : 'Expired';
};

/**
 * Judges the alerts newest first, so a recovery ends only those before it.
 * @param {StoredAlert[]} alerts - Newest first
 * @param {Current} current - What they are about
 * @returns {Verdict[]} What to write, without the alerts that stay as they are
 */
const judge = (alerts, current) => {
  /** @type {Map<string,string>} */
  const ended = new Map();
  /** @type {Map<string,Verdict>} */
  const verdicts = new Map();
  for (const alert of alerts) {
    const { id, at, data } = alert;
    const notice = isNotice(data);
    const reason = notice ? null : reasonOf(alert, ended, current);
    if (replaced.has(data.kind)) {
      ended.set(keyOf(data.kind, refOf(alert)), 'Replaced by a newer alert');
    }
    if (data.resolves) {
      ended.set(keyOf(data.resolves, refOf(alert)), String(data.alertTitle));
    }
    // An orchestrator raises the same screen once an hour. If it shows again
    // sooner, this alert has to come back.
    const final =
      notice ||
      (reason !== null &&
        (reason !== RECOVERED || at <= current.now - HOUR_MS));
    if (final || reason !== alert.reason) {
      const verdict = { reason, final, silent: reason === alert.reason };
      const key = JSON.stringify(verdict);
      const group = verdicts.get(key) ?? { ...verdict, ids: [] };
      group.ids.push(id);
      verdicts.set(key, group);
    }
  }
  return [...verdicts.values()];
};

/**
 * @param {ServiceDeps['store']} store - Event log
 * @param {number[]} ids - Alerts to change
 * @param {{reason:string|null,closedAt:number|null,unset:'alert_reason'|'alert_closed_at'}} change - New values, for rows still without one
 * @returns {Promise<number>} How many rows changed
 */
const write = async (store, ids, { reason, closedAt, unset }) => {
  let count = 0;
  for (let i = 0; i < ids.length; i += BATCH) {
    const batch = ids.slice(i, i + BATCH);
    const { changes } = await store.run(
      `UPDATE events SET alert_reason = ?, alert_closed_at = ?
       WHERE type = 'alert' AND ${unset} IS NULL AND id IN ${sqlList(batch)}`,
      [reason, closedAt, ...batch]
    );
    count += changes;
  }
  return count;
};

/**
 * Tells every dashboard once, whatever the number of alerts.
 * @param {ServiceDeps['tx']} tx - Open transaction
 * @param {number} count - Alerts that read differently now
 * @returns {Promise<number>} The count it was given
 */
const announce = async (tx, count) => {
  if (count) {
    await tx.append('alert.changed', null, { count });
  }
  return count;
};

/**
 * Closes the alerts that are no longer true and expires the oldest ones.
 * @param {ServiceDeps} deps - Store, clock and transactor
 * @param {{satellite?:boolean}} [node] - Whether this is a satellite's own store
 * @returns {Promise<number>} How many alerts changed
 */
export const sweepAlerts = async (deps, { satellite = false } = {}) => {
  const { store, clock, tx } = deps;
  const rows = await store.all(
    `SELECT id, at, subject_kind, subject_id, data, alert_reason FROM events
     WHERE type = 'alert' AND alert_closed_at IS NULL ORDER BY id DESC`
  );
  if (!rows.length) {
    return 0;
  }
  const alerts = rows.map(row => ({
    id: Number(row.id),
    at: Number(row.at),
    kind: row.subject_kind,
    ref: row.subject_id,
    reason: row.alert_reason,
    data: fromJson(row.data, {}),
  }));
  const open = alerts.filter(({ data }) => !isNotice(data));
  const subjects = await readSubjects(store, open, satellite);
  const reviews = await readRecoveryReviews(store, satellite ? [] : open);
  const states = await readStates(store, open);
  const now = clock.now();
  const verdicts = judge(alerts, { subjects, reviews, states, now });
  if (!verdicts.length) {
    return 0;
  }
  return tx.run(async () => {
    let count = 0;
    for (const { reason, final, silent, ids } of verdicts) {
      const closedAt = final ? now : null;
      const change = {
        reason,
        closedAt,
        unset: /** @type {const} */ ('alert_closed_at'),
      };
      const changed = await write(store, ids, change);
      count += silent ? 0 : changed;
    }
    return announce(tx, count);
  });
};

/**
 * Alerts from before 0.3 name no repeats, so each stands for itself.
 * @param {Row} row - Stored alert
 * @returns {string | number} The repeat key
 */
const repeatKey = row => fromJson(row.data, {}).dedupeKey ?? Number(row.id);

/**
 * Closes alerts for everyone, with the earlier repeats of each. A repeat that
 * came in since the caller looked stays open.
 * @param {ServiceDeps} deps - Store, clock and transactor
 * @param {number[]} ids - Alerts to dismiss
 * @returns {Promise<number>} How many alerts were closed
 */
export const dismissAlerts = ({ store, clock, tx }, ids) =>
  tx.run(async () => {
    const chosen = await store.all(
      `SELECT id, data FROM events
       WHERE type = 'alert' AND id IN ${sqlList(ids)} ORDER BY id`,
      ids
    );
    const newest = new Map(chosen.map(row => [repeatKey(row), Number(row.id)]));
    const open = await store.all(
      "SELECT id, data FROM events WHERE type = 'alert' AND alert_closed_at IS NULL"
    );
    const repeats = open
      .filter(row => Number(row.id) < (newest.get(repeatKey(row)) ?? 0))
      .map(row => Number(row.id));
    const count = await write(store, [...new Set([...ids, ...repeats])], {
      reason: 'Dismissed',
      closedAt: clock.now(),
      unset: 'alert_reason',
    });
    return announce(tx, count);
  });

/**
 * Old job alerts stay fresh for a different time than all others.
 *
 * @param {number} at - When an alert was raised
 * @param {unknown} kind - Its kind
 * @param {number} now - Current time
 * @returns {boolean} Whether it is too old to count
 */
const isStale = (at, kind, now) =>
  at <= now - (kind === 'job' ? JOB_STALE_MS : DAY_MS);

/**
 * Reads the open alerts whose data matches every given field.
 *
 * @param {ServiceDeps['store']} store - Event log
 * @param {Record<string,unknown>} match - Values the alerts' fields have
 * @returns {Promise<Row[]>} The matching rows
 */
const openAlerts = async (store, match) => {
  const rows = await store.all(
    `SELECT id, at, data FROM events WHERE ${ALERT_VIEWS.open}`
  );
  const wanted = Object.entries(match);
  return rows.filter(row => {
    const data = fromJson(row.data, {});
    return wanted.every(([key, value]) => data[key] === value);
  });
};

/**
 * Closes the open alerts about something its producer knows is over.
 * @param {ServiceDeps} deps - Store, clock and transactor
 * @param {Record<string,unknown>} match - Values their fields have
 * @param {string} reason - Why they are over, for History
 * @returns {Promise<number>} How many alerts were closed
 */
export const endAlerts = async ({ store, clock, tx }, match, reason) => {
  const rows = await openAlerts(store, match);
  if (!rows.length) {
    return 0;
  }
  return tx.run(async () => {
    const ids = rows.map(row => Number(row.id));
    const closedAt = clock.now();
    const count = await write(store, ids, {
      reason,
      closedAt,
      unset: 'alert_closed_at',
    });
    return announce(tx, count);
  });
};

/**
 * Whether an alert still asks for action, so another one would add nothing.
 * @param {Pick<ServiceDeps,'store'|'clock'>} deps - Store and clock
 * @param {Record<string,unknown>} match - Values its fields have
 * @returns {Promise<boolean>} Whether there is one
 */
export const hasFreshAlert = async ({ store, clock }, match) => {
  const rows = await openAlerts(store, match);
  return rows.some(row => !isStale(Number(row.at), match.kind, clock.now()));
};

/**
 * Whether an alert is open, however old it is.
 * @param {Pick<ServiceDeps,'store'>} deps - Store
 * @param {Record<string,unknown>} match - Values its fields have
 * @returns {Promise<boolean>} Whether there is one
 */
export const hasOpenAlert = async ({ store }, match) => {
  const rows = await openAlerts(store, match);
  return rows.length > 0;
};

/**
 * Raises an alert unless the same one still asks for action.
 * @param {Pick<ServiceDeps,'store'|'clock'|'tx'>} deps - Store, clock and transactor
 * @param {Subject} subject - What it is about
 * @param {{level:string,kind:string,text:string}} data - The alert
 */
export const raiseOnce = async (deps, subject, data) => {
  const { kind, text } = data;
  const told = await hasFreshAlert(deps, { kind, text });
  if (!told) {
    await deps.tx.append('alert', subject, data);
  }
};

/**
 * Adds what the last pass found, whether an open alert is old, and the current
 * title of its job.
 * @param {ServiceDeps} deps - Store and clock
 * @param {Row[]} rows - Stored alerts
 * @param {VespiaryEvent[]} events - The same alerts, changed in place
 * @returns {Promise<VespiaryEvent[]>} The same events, annotated
 */
export const withLifecycle = async ({ store, clock }, rows, events) => {
  const ids = events.flatMap(e =>
    e.subjectKind === 'job' && e.subjectId ? [e.subjectId] : []
  );
  /** @type {Row[]} */
  let jobs = [];
  if (ids.length) {
    jobs = await store.all(
      `SELECT id, title FROM jobs WHERE id IN ${sqlList(ids)}`,
      ids
    );
  }
  const titles = new Map(jobs.map(job => [job.id, job.title]));
  for (const [i, { at, subjectId, data }] of events.entries()) {
    const { alert_reason: reason, alert_closed_at: closedAt } = rows[i];
    if (reason) {
      data.resolved = true;
      data.resolution = reason;
    } else if (closedAt === null) {
      data.stale = isStale(at, data.kind, clock.now());
    }
    if (titles.has(subjectId)) {
      data.subjectTitle = titles.get(subjectId);
    }
  }
  return events;
};
