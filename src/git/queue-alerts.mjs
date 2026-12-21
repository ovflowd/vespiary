import { group } from './queue-summary.mjs';
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Lane,Entry} from './merge.mjs' */

/** @param {Entry} e - Terminal failure */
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

/** @param {ModuleContext} ctx - Daemon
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
  if (Boolean(ids.length) === Boolean(next.length)) {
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

/** @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Current queue
 * @param {Entry} e - Failed work */
async function warn(ctx, lane, e) {
  if (e.credentials === 3 && e.account && e.state === 'failed') {
    await account(ctx, e, e.account, false);
    return;
  }
  const cause = causeOf(e);
  if (e.alerted === cause && cause !== 'unknown-outcome') {
    return;
  }
  e.alerted = cause;
  await ctx.services.eventsLog.append('alert', {
    subject: { kind: 'job', id: e.id },
    data: {
      level: 'warn',
      kind: 'merge.failure',
      jobId: e.id,
      cta: 'Open job',
      text: `${lane.name} ${e.id} ${e.state} ${e.reason ?? e.candidate}`,
      alertTitle: `Merge ${e.state}`,
      sha: e.candidate,
      details: { cause, message: e.reason },
    },
  });
}

/** Keep incident state in the same transaction as the queue transition.
 * @param {ModuleContext} ctx - Daemon
 * @param {Lane} old - Stored work
 * @param {Lane} lane - New queue */
export async function incidents(ctx, old, lane) {
  const current = new Map(lane.entries.map(item => [item.id, item]));
  for (const before of old.entries) {
    const e = current.get(before.id);
    if (!e || (before.state === e.state && before.review === e.review)) {
      continue;
    }
    if (
      e.cause !== 'superseded' &&
      ['failed', 'unknown: verify'].includes(e.state)
    ) {
      await warn(ctx, lane, e);
    }
    if (
      e.cause !== 'superseded' &&
      before.review === e.review &&
      group(e) !== 'Retired'
    ) {
      continue;
    }
    if (['retired', 'superseded'].includes(e.state)) {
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
        },
      });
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
        },
      });
    }
  }
}

/** @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Current queue
 * @param {Entry} e - Confirmed work */
export async function resolveApproval(ctx, lane, e) {
  await ctx.services.eventsLog.append('alert', {
    subject: { kind: 'job', id: e.id },
    data: {
      level: 'info',
      kind: 'job',
      jobId: e.id,
      text: `${lane.name} ${e.id} landed ${e.reason ?? e.candidate}`,
      alertTitle: 'Merge landed',
      sha: e.candidate,
      details: { message: e.reason },
      severity: 'success',
      resolves: 'review.autopilot',
    },
  });
}
