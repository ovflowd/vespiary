import { MINUTE_MS, SECOND_MS } from '#core/constants.mjs';

import { KV_ALERTS_KEY, KV_NAMESPACE } from './constants.mjs';
import { findKind } from './kinds.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { RunnerPool } from './types.d.ts' */

/** States in which a pool that should run is not serving sessions. */
const DOWN_STATES = new Set([
  'down',
  'failed',
  'degraded',
  'blocked',
  'not-installed',
]);

/**
 * Appends a runner alert. Its text names the pool, node and state only:
 * vendor error text and account details stay on the dashboard.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {RunnerPool} pool - The pool
 * @param {{ level: string, kind: string, text: string, resolves?: string }} alert
 * - The alert, and the kind it ends
 * @returns {Promise<void>}
 */
const raise = async (ctx, pool, alert) => {
  await ctx.services.eventsLog.append('alert', {
    subject: { kind: 'runner', id: pool.id },
    data: { ...alert, poolId: pool.id, nodeId: pool.nodeId },
  });
};

/**
 * Whether a pool that should run has not served sessions for long enough
 * to alert. A missing install alerts at once: it never fixes itself.
 *
 * @param {RunnerPool} pool - The pool
 * @param {number} now - The time
 * @param {number} downAfter - How long down before an alert, in ms
 * @returns {boolean} True when it should alert
 */
const isDown = (pool, now, downAfter) => {
  const { state, downSince } = pool.status;

  if (pool.desired !== 'running' || !DOWN_STATES.has(state)) {
    return false;
  }

  if (state === 'not-installed') {
    return true;
  }

  return typeof downSince === 'number' && now - downSince >= downAfter;
};

/**
 * The text of a `runner.down` alert: the pool, its state and what stops
 * working, never the runner's own error text.
 *
 * @param {RunnerPool} pool - The pool
 * @returns {string} The text
 */
const downText = pool => {
  const { state, busy = 0 } = pool.status;
  const kind = findKind(pool.kind);
  const sessions =
    !kind || kind.shape === 'standalone'
      ? ''
      : ` (${busy} ${kind.work}(s) still running)`;

  return `Runner pool ${pool.name} is ${state}${sessions}; ${kind?.serves ?? 'its sessions wait'}.`;
};

/**
 * Raises each problem once and reports recovery. A persistent cleanup
 * fault gets reminders while the pool should run.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {RunnerPool} pool - The pool
 * @param {{ raised: Record<string, number>, now: number, repeat: number }} state - The
 * alerts raised so far (changed in place) and the time
 * @returns {Promise<boolean>} Whether any alert was raised or cleared
 */
const watchProblems = async (ctx, pool, { raised, now, repeat }) => {
  const known = findKind(pool.kind)?.problems;

  if (!known) {
    return false;
  }

  const status = /** @type {Record<string, any>} */ (pool.status);
  const problems = new Set(
    Array.isArray(status.problems) ? status.problems : []
  );
  let changed = false;

  for (const [problem, text] of Object.entries(known.texts)) {
    const key = `${pool.id}:${problem}`;
    const active = pool.desired !== 'stopped' && problems.has(problem);

    const overdue =
      problem === 'cleanup' &&
      pool.desired === 'running' &&
      now - raised[key] >= repeat;

    if (active && (raised[key] === undefined || overdue)) {
      await raise(ctx, pool, {
        level: 'warn',
        kind: `${known.alert}.${problem}`,
        text: text.replaceAll('{pool}', pool.name),
      });
      raised[key] = now;
      changed = true;
    } else if (!active && raised[key] !== undefined) {
      await raise(ctx, pool, {
        level: 'info',
        kind: `${known.alert}.recovered`,
        resolves: `${known.alert}.${problem}`,
        text: `${known.noun} ${pool.name}: ${problem} resolved.`,
      });
      delete raised[key];
      changed = true;
    }
  }

  return changed;
};

/**
 * Forgets the alerts of pools that no longer exist.
 *
 * @param {Record<string, number>} raised - The alerts, changed in place
 * @param {RunnerPool[]} pools - The pools
 * @returns {boolean} Whether any was forgotten
 */
const forgetRemoved = (raised, pools) => {
  let changed = false;

  for (const id of Object.keys(raised)) {
    if (!pools.some(pool => id === pool.id || id.startsWith(`${pool.id}:`))) {
      delete raised[id];
      changed = true;
    }
  }

  return changed;
};

/**
 * Raises `runner.down` for a pool that stays down (again every `repeat`
 * for kinds that repeat), and `runner.recovered` once it is back.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {RunnerPool} pool - The pool
 * @param {{ raised: Record<string, number>, now: number, downAfter: number,
 * repeat: number }} state - The alerts raised so far (changed in place),
 * the time and the alert settings
 * @returns {Promise<boolean>} Whether any alert was raised or cleared
 */
const watchDown = async (ctx, pool, { raised, now, downAfter, repeat }) => {
  const { state } = pool.status;
  const down = isDown(pool, now, downAfter);
  const last = raised[pool.id];
  // Kinds that do not repeat alert once, then again only on recovery.
  const again = findKind(pool.kind)?.repeatAlerts !== false;

  if (down && (last === undefined || (again && now - last >= repeat))) {
    await raise(ctx, pool, {
      level: 'warn',
      kind: 'runner.down',
      text: downText(pool),
    });
    raised[pool.id] = now;

    return true;
  }

  if (!down && last !== undefined) {
    await raise(ctx, pool, {
      level: 'info',
      kind: 'runner.recovered',
      text: `Runner pool ${pool.name} is ${state} again.`,
    });
    delete raised[pool.id];

    return true;
  }

  return false;
};

/**
 * Leader-side check of every runner pool: alerts once a pool that should
 * run has been down for `downAfterSec`, repeats every `repeatMin` while it
 * stays down (kinds such as Codex alert only once), and says when it is
 * back. Which alerts are raised lives in kv,
 * so a new leader does not repeat them.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<void>}
 */
export const watchRunners = async ctx => {
  if (!ctx.isLeader()) {
    return;
  }

  const settings = await ctx.services.settings.get('runners');
  const pools = await ctx.services.runners.listPools();
  const stored = await ctx.services.kv.get(KV_NAMESPACE, KV_ALERTS_KEY);
  /** @type {Record<string, number>} */
  const raised = stored && typeof stored === 'object' ? { ...stored } : {};
  const now = ctx.clock.now();
  const downAfter = settings.alerts.downAfterSec * SECOND_MS;
  const repeat = settings.alerts.repeatMin * MINUTE_MS;
  let changed = false;

  for (const pool of pools) {
    const flipped = await watchDown(ctx, pool, {
      raised,
      now,
      downAfter,
      repeat,
    });

    changed = changed || flipped;
  }

  for (const pool of pools) {
    const flipped = await watchProblems(ctx, pool, { raised, now, repeat });

    changed = changed || flipped;
  }

  const forgot = forgetRemoved(raised, pools);

  if (changed || forgot) {
    await ctx.services.kv.set(KV_NAMESPACE, KV_ALERTS_KEY, raised);
  }
};
