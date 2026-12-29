import { missingCheckReason } from './check-reports.mjs';
import { QUEUE_NAMESPACE } from './constants.mjs';
import { group } from './summary.mjs';
/** @import {LaneContext} from './types.d.ts' */
/** @import {Lane,Entry} from './merge.mjs' */
/** @typedef {{kind:string,projectId:string,base:string,laneKey?:string}} CheckIssue */

/** These close an earlier alert without a notification of their own. The digest
 * reports what the queue retired. */
const unannounced = { resolved: true, notifyChat: false };

/**
 * @param {Entry} e - Terminal failure
 * @returns {'checks' | 'policy' | 'unknown-outcome' | 'retry-limit' | 'conflict' | 'integration'}
 * The stored or inferred cause used to classify queue alerts.
 */
function causeOf(e) {
  if (e.state === 'unknown: verify') {
    return 'unknown-outcome';
  }
  if (e.cause === 'retry-limit') {
    return e.cause;
  }
  if (
    /permission|policy|signature|unsigned|denied|authorization/i.test(
      e.reason ?? ''
    )
  ) {
    return 'policy';
  }
  if (/checks|CI failed/i.test(e.reason ?? '')) {
    return 'checks';
  }
  if (/blocker|conflict/i.test(e.reason ?? '')) {
    return 'conflict';
  }
  return 'integration';
}

/** @param {LaneContext} ctx - Daemon
 * @param {Entry} e - Associated work
 * @param {string} node - Login owner
 * @param {boolean} recover - Entry left the incident */
async function account(ctx, e, node, recover) {
  const { kv, eventsLog } = ctx.services;
  const ns = 'merge.login';
  const saved = await kv.get(ns, node);
  const ids = /** @type {string[]} */ (saved ?? []);
  const next = ids.filter(id => id !== e.id);
  if (!recover) {
    next.push(e.id);
  }
  await kv.set(ns, node, next);
  let known = !ids.length || next.length > 0;
  if (!recover) {
    const asking = await eventsLog.hasFreshAlert({ kind: ns, accountId: node });
    known = ids.length > 0 && asking;
  }
  if (known) {
    return;
  }
  const title = recover
    ? 'GitHub login alert cleared'
    : `Re-authorize GitHub on ${node}`;
  await eventsLog.append('alert', {
    subject: { kind: 'node', id: node },
    data: {
      level: recover ? 'info' : 'warn',
      kind: recover ? 'merge.recovered' : 'merge.login',
      accountId: node,
      alertTitle: title,
      text: title,
      cta: 'Open log',
      details: { cause: 'credentials', node },
      ...(recover ? { resolves: 'merge.login', severity: 'success' } : {}),
    },
  });
}

/** @param {LaneContext} ctx - Daemon
 * @param {Lane} lane - Current queue
 * @param {Entry} e - Failed work */
async function warn(ctx, lane, e) {
  if (e.credentials === 3 && e.account && e.state === 'failed') {
    await account(ctx, e, e.account, false);
    return;
  }
  const { eventsLog } = ctx.services;
  const cause = causeOf(e);
  if (e.alerted === cause && cause !== 'unknown-outcome') {
    // Someone may have dismissed the last one, or it is too old to notice.
    const asking = await eventsLog.hasFreshAlert({
      kind: 'merge.failure',
      jobId: e.id,
    });
    if (asking) {
      return;
    }
  }
  e.alerted = cause;
  await eventsLog.append('alert', {
    subject: { kind: 'job', id: e.id },
    data: {
      level: 'warn',
      kind: 'merge.failure',
      jobId: e.id,
      cta: 'Open job',
      text: `${lane.name} ${e.id} ${e.state} ${e.reason ?? e.candidate}`,
      alertTitle: `Merge ${e.state}`,
      sha: e.candidate,
      details: { cause, base: lane.base, message: e.reason },
    },
  });
}

/** The audit log outlives the entry, which leaves the queue later.
 * @param {LaneContext} ctx - Daemon
 * @param {Lane} lane - Current queue
 * @param {Entry} e - Work the queue itself retired */
export async function recordRetirement(ctx, lane, e) {
  await ctx.services.audit.record({
    actor: 'merge-queue',
    via: 'merge-queue',
    action: `merge.${e.state}`,
    target: e.id,
    data: {
      project: lane.project,
      base: lane.base,
      reason: e.reason,
      supersededBy: e.supersededBy,
      head: e.head,
      observedBase: e.observedBase,
    },
  });
}

/** One alert covers an uncertain batch.
 * @param {Entry} e - Changed work
 * @returns {boolean}
 * False for superseded work or uncertain entries covered by a leader.
 */
const needsAlert = e =>
  e.cause !== 'superseded' &&
  (e.state === 'failed' || (e.state === 'unknown: verify' && !e.leader));

/** A batch that pauses the queue leaves no failed entry to report.
 * @param {LaneContext} ctx - Daemon
 * @param {Lane} old - Stored queue
 * @param {Lane} lane - New queue */
async function stoppage(ctx, old, { project, name, base, pauseReason }) {
  if (Boolean(old.pauseReason) === Boolean(pauseReason)) {
    return;
  }
  const incident = pauseReason
    ? {
        level: 'warn',
        kind: 'merge.paused',
        alertTitle: 'Merge queue paused',
        text: `${name} on ${base} stopped landing work. ${pauseReason}. Fix the branch, then resume the queue`,
        details: { base, message: pauseReason },
      }
    : {
        level: 'info',
        kind: 'merge.recovered',
        resolves: 'merge.paused',
        severity: 'success',
        text: 'Merge queue resumed',
      };
  await ctx.services.eventsLog.append('alert', {
    subject: { kind: 'project', id: project },
    data: { ...incident, projectId: project },
  });
}

/** States an entry reaches only once its integration works. */
const integrated = new Set(['needs decision', 'approved', 'landing']);
const missingCheckKind = 'merge.missing-check';
const inactiveCheckIncidents = 'merge.inactive-check-incident';

/** @param {Entry} before - Stored entry
 * @param {Entry} e - Same work now
 * @returns {boolean | '' | undefined}
 * True when the old alert no longer applies to the current review or integration.
 */
function settled(before, e) {
  return (
    e.cause === 'superseded' ||
    before.review !== e.review ||
    group(e) === 'Retired' ||
    ((before.alerted || before.account) && integrated.has(e.state))
  );
}

/** @param {Entry} entry - Current work
 * @returns {boolean} Whether a missing report still holds the queue entry */
const missingCheck = entry =>
  entry.checksWait?.missingAt !== undefined && group(entry) === 'Landing';

/** @param {Entry|undefined} entry - Current waiter
 * @returns {number|undefined} Time of the last complete missing report */
const missingObservedAt = entry => entry?.checksWait?.missingAt;

/** One alert covers all candidates waiting for workflows on this branch.
 * @param {LaneContext} ctx - Daemon
 * @param {Entry[]} prior - Persisted entries before applying new terms
 * @param {Lane} lane - New queue */
export async function checkIncident(ctx, prior, lane) {
  const { eventsLog, kv } = ctx.services;
  const missing = lane.entries.find(missingCheck);
  const before = prior.find(missingCheck);
  const reason = retainMissingReason(missing, before);
  const key = JSON.stringify([lane.project, lane.base]);
  if (
    missing?.id === before?.id &&
    (!reason || (before && reason === missingCheckReason(before)))
  ) {
    if (!reason || missingObservedAt(missing) === missingObservedAt(before)) {
      return;
    }
    // A re-enabled lane can still hold the candidate its old alert named.
    const inactive = await kv.get(inactiveCheckIncidents, lane.key);
    const legacy = await kv.get(inactiveCheckIncidents, key);
    if (!inactive && !legacy) {
      return;
    }
  }
  const issue = {
    kind: missingCheckKind,
    projectId: lane.project,
    base: lane.base,
  };
  if (before) {
    await eventsLog.endAlerts(
      issue,
      missing
        ? 'The missing check wait changed'
        : 'No candidate waits for a missing check'
    );
  }
  if (reason) {
    await kv.delete(inactiveCheckIncidents, lane.key);
    await kv.delete(inactiveCheckIncidents, key);
    await eventsLog.append('alert', {
      subject: { kind: 'project', id: lane.project },
      data: {
        ...issue,
        laneKey: lane.key,
        level: 'warn',
        alertTitle: 'Required check missing on a merge candidate',
        text: `${lane.name}/${lane.base} ${reason}`,
      },
    });
  }
}

/** Older waits stored the observation on the entry's display reason.
 * @param {Entry|undefined} missing - Current waiter
 * @param {Entry|undefined} before - Previous waiter
 * @returns {string|undefined} Complete observation for the current candidate */
function retainMissingReason(missing, before) {
  const reason = missing && missingCheckReason(missing);
  if (
    !reason &&
    missing?.checksWait &&
    before &&
    missing.id === before.id &&
    missing.checksWait.candidate === before.checksWait?.candidate
  ) {
    missing.checksWait.missingReason = missingCheckReason(before);
    return missing.checksWait.missingReason;
  }
  return reason;
}

/** Close missing-check incidents for lanes the worker no longer visits.
 * @param {LaneContext} ctx - Daemon
 * @param {Map<string,Map<string,string>|undefined>} active - Effective target keys, unknown if settings could not be read
 * @param {AbortSignal} [signal] - Ends the pass */
export async function closeInactiveCheckIncidents(ctx, active, signal) {
  const { eventsLog } = ctx.services;
  let before;
  for (;;) {
    if (signal?.aborted) {
      return;
    }
    const page = await eventsLog.recent({ alerts: 'open', before });
    if (!page.length) {
      return;
    }
    before = page.at(-1)?.id;
    for (const { data } of page) {
      const { kind, projectId, base, laneKey } = data;
      if (
        kind !== missingCheckKind ||
        typeof projectId !== 'string' ||
        typeof base !== 'string'
      ) {
        continue;
      }
      const bases = active.get(projectId);
      if (!bases && active.has(projectId)) {
        continue;
      }
      await closeInactiveCheckIncident(
        ctx,
        {
          kind,
          projectId,
          base,
          laneKey: typeof laneKey === 'string' ? laneKey : undefined,
        },
        bases
      );
    }
  }
}

/** Resolve the report against the lane for this repository and target.
 * @param {LaneContext} ctx - Daemon
 * @param {CheckIssue} issue - Alert about one missing report
 * @param {Map<string,string>|undefined} bases - Effective lanes if the project still exists */
async function closeInactiveCheckIncident(ctx, issue, bases) {
  const { eventsLog, kv } = ctx.services;
  const key = bases?.get(issue.base);
  if (key && key === issue.laneKey) {
    return;
  }
  if (key && !issue.laneKey) {
    // Older alerts named only the branch. Keep them if the current repository
    // still has a candidate waiting for a missing check.
    /** @type {Lane|undefined} */
    const lane = await kv.get(QUEUE_NAMESPACE, key);
    if (lane?.entries.some(missingCheck)) {
      return;
    }
  }
  await kv.transaction(async () => {
    const ended = await eventsLog.endAlerts(
      issue,
      'The merge queue target is inactive'
    );
    if (ended && bases) {
      const incident =
        issue.laneKey ?? JSON.stringify([issue.projectId, issue.base]);
      await kv.set(inactiveCheckIncidents, incident, true);
    }
  });
}

/** Keep incident state in the same transaction as the queue transition.
 * @param {LaneContext} ctx - Daemon
 * @param {Lane} old - Stored work
 * @param {Lane} lane - New queue */
export async function incidents(ctx, old, lane) {
  await stoppage(ctx, old, lane);
  const current = new Map(lane.entries.map(item => [item.id, item]));
  for (const before of old.entries) {
    const e = current.get(before.id);
    if (!e || (before.state === e.state && before.review === e.review)) {
      continue;
    }
    if (needsAlert(e)) {
      await warn(ctx, lane, e);
    }
    if (!settled(before, e)) {
      continue;
    }
    if (['retired', 'superseded', 'landed-equivalent'].includes(e.state)) {
      await recordRetirement(ctx, lane, e);
    }
    if (e.state === 'landed-equivalent') {
      await resolveApproval(ctx, lane, e);
    }
    if (before.account) {
      await account(ctx, before, before.account, true);
    }
    if (before.alerted) {
      delete e.alerted;
      await ctx.services.eventsLog.append('alert', {
        subject: { kind: 'job', id: e.id },
        data: {
          kind: 'merge.recovered',
          resolves: 'merge.failure',
          level: 'info',
          severity: 'success',
          jobId: e.id,
          text: 'Merge issue cleared',
          ...(e.state === 'landed' ? {} : unannounced),
        },
      });
    }
  }
}

/** The queue lands the work from here and asks for itself when it needs someone.
 * @param {LaneContext} ctx - Daemon
 * @param {Entry} e - Reviewed work the queue took */
export async function joined({ services }, { id, head }) {
  await services.eventsLog.endAlerts(
    { kind: 'review.autopilot', workId: id, status: 'approved', sha: head },
    'Joined the merge queue'
  );
}

/** @param {LaneContext} ctx - Daemon
 * @param {Lane} lane - Current queue
 * @param {Entry} e - Confirmed work, whose approval alert names the original if it is a repair */
export async function resolveApproval(ctx, lane, e) {
  const id = e.gate?.of ?? e.id;
  await ctx.services.eventsLog.append('alert', {
    subject: { kind: 'job', id },
    data: {
      level: 'info',
      kind: 'job',
      jobId: id,
      text: `${lane.name} ${id} landed ${e.reason ?? e.candidate}`,
      alertTitle: 'Merge landed',
      sha: e.candidate,
      details: { message: e.reason },
      severity: 'success',
      resolves: 'review.autopilot',
      ...(e.state === 'landed' ? {} : unannounced),
    },
  });
}
