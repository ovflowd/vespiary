import { group } from './summary.mjs';
/** @import {LaneContext} from './types.d.ts' */
/** @import {Lane,Entry} from './merge.mjs' */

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
  const tried = lane.entries.flatMap(row =>
    row.fix && e.series && row.series === e.series ? [row.fix] : []
  );
  const said = tried.length ? `. Fix jobs tried: ${tried.join(', ')}` : '';
  await eventsLog.append('alert', {
    subject: { kind: 'job', id: e.id },
    data: {
      level: 'warn',
      kind: 'merge.failure',
      jobId: e.id,
      cta: 'Open job',
      text: `${lane.name} ${e.id} ${e.state} ${e.reason ?? e.candidate}${said}`,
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
        text: `${name} on ${base} stopped landing work. ${pauseReason}. Fix the cause, then resume the queue`,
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

/** The search for why a required check is red ended with something for a
 * person, long after the entry failed, so it is said then.
 * @param {LaneContext} ctx - Daemon
 * @param {Lane} old - Stored work
 * @param {Lane} lane - New queue */
async function foundOut(ctx, old, lane) {
  const before = new Map(old.entries.map(item => [item.id, item.ciCause]));
  const told = lane.entries.filter(
    e => e.ciCause?.verdict === 'told' && before.get(e.id)?.verdict !== 'told'
  );
  for (const e of told) {
    delete e.alerted;
    await warn(ctx, lane, e);
  }
}

/** Keep incident state in the same transaction as the queue transition.
 * @param {LaneContext} ctx - Daemon
 * @param {Lane} old - Stored work
 * @param {Lane} lane - New queue */
export async function incidents(ctx, old, lane) {
  await stoppage(ctx, old, lane);
  const current = new Map(lane.entries.map(item => [item.id, item]));
  await foundOut(ctx, old, lane);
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

const GRANT_ENDED = 'merge.grant-ended';

/** Nobody took the grant away, so an owner may still count on it.
 * @param {LaneContext} ctx - Daemon
 * @param {Lane} lane - Queue that landed on its own before an upgrade */
export async function askToTurnOn({ services }, { project, name, base, key }) {
  await services.eventsLog.append('alert', {
    subject: { kind: 'project', id: project },
    data: {
      level: 'warn',
      kind: GRANT_ENDED,
      projectId: project,
      queue: key,
      alertTitle: 'Automatic landing is off',
      text: `Automatic landing on ${name}/${base} ended with the upgrade, because the earlier release kept no record of the passkey. An owner has to turn it on again in the merge queue. Until then each change needs approval.`,
    },
  });
}

/** @param {LaneContext} ctx - Daemon
 * @param {Lane} lane - Queue with a new grant */
export async function turnedOn({ services }, { key }) {
  await services.eventsLog.endAlerts(
    { kind: GRANT_ENDED, queue: key },
    'An owner gave a new approval'
  );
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
