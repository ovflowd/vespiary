import { MINUTE_MS, SECOND_MS } from '#core/constants.mjs';

import { KV_ALERTS_KEY, KV_NAMESPACE } from './constants.mjs';
import { RUNNER_KINDS } from './kinds.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { RunnerPool } from './types.d.ts' */

/** States in which a pool that should run is not serving sessions. */
const DOWN_STATES = new Set(['down', 'failed', 'degraded', 'not-installed']);

/**
 * What each GitHub pool problem says, raised once and cleared once; `{pool}`
 * is the pool's name. The text names the pool only: GitHub's messages stay
 * on the dashboard.
 *
 * @type {Record<string, string>}
 */
const GITHUB_PROBLEMS = {
  register:
    'GitHub runner pool {pool} cannot register runners; see vespiary runners show {pool}.',
  offline:
    'A runner of GitHub pool {pool} has been offline on GitHub while idle for over two minutes.',
  version:
    'The runner version of GitHub pool {pool} stops getting jobs within 14 days.',
  cleanup:
    'A slot of GitHub pool {pool} failed its cleanup after a job and is out of service; check it, then run vespiary runners restart {pool}.',
  disk: 'Free disk on the node of GitHub pool {pool} is below its floor; no new runners start.',
  visibility:
    'GitHub pool {pool} is blocked: its scope admits repositories it may not serve (public or internal); idle runners were removed.',
};

/**
 * Appends a runner alert. Its text names the pool, node and state only:
 * vendor error text and account details stay on the dashboard.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {RunnerPool} pool - The pool
 * @param {{ level: string, kind: string, text: string }} alert - The alert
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
  const kind = RUNNER_KINDS[pool.kind];
  const work = pool.kind === 'github' ? 'job(s)' : 'session(s)';
  const sessions =
    kind?.shape === 'standalone' ? '' : ` (${busy} ${work} still running)`;

  return `Runner pool ${pool.name} is ${state}${sessions}; ${kind?.serves ?? 'its sessions wait'}.`;
};

/**
 * Raises each problem of a GitHub pool once, and says once when it is gone.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {RunnerPool} pool - The pool
 * @param {{ raised: Record<string, number>, now: number }} state - The
 * alerts raised so far (changed in place) and the time
 * @returns {Promise<boolean>} Whether any alert was raised or cleared
 */
const watchGithubPool = async (ctx, pool, { raised, now }) => {
  const status = /** @type {Record<string, any>} */ (pool.status);
  const problems = new Set(
    Array.isArray(status.problems) ? status.problems : []
  );
  let changed = false;

  for (const [problem, text] of Object.entries(GITHUB_PROBLEMS)) {
    const key = `${pool.id}:${problem}`;
    const active = pool.desired !== 'stopped' && problems.has(problem);

    if (active && raised[key] === undefined) {
      await raise(ctx, pool, {
        level: 'warn',
        kind: `runner.github.${problem}`,
        text: text.replaceAll('{pool}', pool.name),
      });
      raised[key] = now;
      changed = true;
    } else if (!active && raised[key] !== undefined) {
      await raise(ctx, pool, {
        level: 'info',
        kind: 'runner.github.recovered',
        text: `GitHub pool ${pool.name}: ${problem} resolved.`,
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
  const again = RUNNER_KINDS[pool.kind]?.repeatAlerts !== false;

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

  for (const pool of pools.filter(item => item.kind === 'github')) {
    const flipped = await watchGithubPool(ctx, pool, { raised, now });

    changed = changed || flipped;
  }

  const forgot = forgetRemoved(raised, pools);

  if (changed || forgot) {
    await ctx.services.kv.set(KV_NAMESPACE, KV_ALERTS_KEY, raised);
  }
};
