import { ALIVE_UNIT_STATES, STARTUP_GRACE_MS } from '#runners/constants.mjs';
import { optionWarnings } from '#runners/github/options.mjs';

/** @import { GithubPass } from '#runners/github/pass.mjs' */
/** @import { PoolStatus } from '#runners/types.d.ts' */
/** @import { GithubSlotStatus } from '#runners/github/types.d.ts' */

/** Pool states that count as down for the alert. */
const BAD = new Set(['down', 'failed', 'degraded', 'blocked']);

/** A pool not meant to run, while runners are still alive and once not. */
const SETTLING = /** @type {Record<string, [string, string]>} */ ({
  stopped: ['stopping', 'stopped'],
  drained: ['draining', 'drained'],
});

/**
 * The pool's state from its desired state, its slots and its problems.
 *
 * @param {GithubPass} pass - The pass
 * @param {GithubSlotStatus[]} slots - The slots' statuses
 * @returns {string} The state
 */
const poolState = (pass, slots) => {
  const { pool } = pass;
  const alive = slots.some(slot =>
    ALIVE_UNIT_STATES.has(String(slot.activeState))
  );
  const serving = slots.some(slot => ['idle', 'busy'].includes(slot.state));
  const settling = SETTLING[pool.desired];

  if (settling) {
    return alive ? settling[0] : settling[1];
  }

  if (pass.blocked) {
    return 'blocked';
  }

  if (serving) {
    return pass.problems.has('register') ? 'degraded' : 'running';
  }

  const started = Number(pool.status.startedAt ?? 0);

  return pass.now - started < STARTUP_GRACE_MS ? 'starting' : 'down';
};

/**
 * The pool's status as stored for the API, the dashboard and the alerts.
 *
 * @param {GithubPass} pass - The pass
 * @param {GithubSlotStatus[]} slots - The slots' statuses
 * @param {{ free: number | null, installed: number }} host - Free disk and
 * installed slots
 * @returns {PoolStatus & Record<string, unknown>} The status
 */
export const poolStatus = (pass, slots, host) => {
  const { pool, memo } = pass;
  const state = poolState(pass, slots);
  const previous = /** @type {Record<string, any>} */ (pool.status);
  const running = pool.desired === 'running';
  const scope = memo.scope;

  return {
    state,
    busy: slots.filter(item => item.state === 'busy').length,
    idle: slots.filter(item => item.state === 'idle').length,
    installed: host.installed,
    lastError: pass.lastError,
    downSince: BAD.has(state) ? (previous.downSince ?? pass.now) : null,
    appliedRestart: pool.restartGeneration,
    startedAt: running ? (previous.startedAt ?? pass.now) : null,
    backoffUntil: pass.blockedUntil > pass.now ? pass.blockedUntil : null,
    scope: pass.options.scope,
    visibility: scope
      ? { checkedAt: scope.at, allowed: scope.allowed, reason: scope.reason }
      : null,
    runner: {
      version: memo.release.version,
      deprecatesAt: memo.release.deprecatesAt,
    },
    diskFree: host.free,
    // Left on GitHub: a stopped pool is removed only once none are.
    registrations: memo.list ? memo.list.runners.length : null,
    problems: [...pass.problems].toSorted(),
    warnings: [
      ...optionWarnings(pass.options),
      ...(scope?.warnings ?? []),
      ...(memo.list?.truncated
        ? [
            'the scope has more than 10,000 runners: Vespiary reads only the first 10,000, so it may miss stale registrations of its own',
          ]
        : []),
    ],
  };
};
