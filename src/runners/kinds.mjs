import { conflict, invalid } from '#core/errors.mjs';

import { claudeKind } from './claude/kind.mjs';
import { codexKind } from './codex/kind.mjs';
import { githubKind } from './github/kind.mjs';

/** @import { RunnerKind, RunnerPool, RunnersSettings } from './types.d.ts' */

/**
 * Runner kinds by id. A kind is separate from a provider: GitHub Actions has
 * no models or accounts, so it is a kind with `provider: null`. Each kind
 * says how its pools behave (what ends live work, what a secret is, what
 * removing a pool does), so routes, the CLI and the dashboard need no
 * branches on its id. Codex's remote control is experimental and off until
 * `runners.codex.enabled` (docs/runners.md#codex-remote-control-experimental).
 *
 * @type {Readonly<Record<string, RunnerKind>>}
 */
export const RUNNER_KINDS = Object.freeze({
  claude: claudeKind,
  codex: codexKind,
  github: githubKind,
});

export const RUNNER_KIND_IDS = Object.keys(RUNNER_KINDS);

/**
 * A runner kind by id, or null for one this Vespiary does not know: a pool
 * a newer member of the cluster added, or one left by a downgrade. Lists,
 * the reconciler and the doctor skip such a pool instead of failing.
 *
 * @param {string} id - The kind id
 * @returns {RunnerKind | null} The kind
 */
export const findKind = id =>
  Object.hasOwn(RUNNER_KINDS, id) ? RUNNER_KINDS[id] : null;

/**
 * A runner kind by id, for what needs one: refuses a kind this Vespiary
 * does not know.
 *
 * @param {string} id - The kind id
 * @returns {RunnerKind} The kind
 */
export const runnerKind = id => {
  const kind = findKind(id);

  if (!kind) {
    throw invalid(
      `unknown runner kind ${JSON.stringify(id)} (one of ${RUNNER_KIND_IDS.join(', ')})`
    );
  }

  return kind;
};

/**
 * What removing a pool does, in its kind's words. A kind this Vespiary does
 * not know gets words that promise nothing more than the API does: such a
 * pool can still be removed once stopped.
 *
 * @param {string} id - The pool's kind
 * @returns {string} The text
 */
export const removalText = id =>
  findKind(id)?.removal ??
  `Its MCP tokens are revoked. This Vespiary does not know the kind ${id}, so it cannot say what else its node does.`;

/**
 * Drops the options set to null, so each takes its default again: how the
 * API, the CLI (`--option key=`) and the dashboard clear one.
 *
 * @param {unknown} options - The options as stored or given
 * @returns {unknown} The options without nulls
 */
const withoutNulls = options =>
  options !== null && typeof options === 'object' && !Array.isArray(options)
    ? Object.fromEntries(
        Object.entries(options).filter(([, value]) => value !== null)
      )
    : options;

/**
 * A kind's options with their defaults, validated. An option set to null
 * takes its default. Issues name the field as a pool's body does
 * (`options.<key>`), so forms show them next to it.
 *
 * @param {string} id - The kind id
 * @param {unknown} options - The options as stored or given
 * @returns {Record<string, any>} The options
 */
export const kindOptions = (id, options) => {
  const parsed = runnerKind(id).options.safeParse(withoutNulls(options ?? {}));

  if (!parsed.success) {
    throw invalid(
      `invalid ${id} runner options`,
      parsed.error.issues.map(issue => ({
        ...issue,
        path: ['options', ...issue.path],
      }))
    );
  }

  return parsed.data;
};

/**
 * Whether an action restarts what a pool runs: a restart, or a start of a
 * failed pool, which restarts everything it runs.
 *
 * @param {Pick<RunnerPool, 'status'>} pool - The pool
 * @param {string} action - The action
 * @returns {boolean} Whether it restarts
 */
export const restarts = (pool, action) =>
  action === 'restart' ||
  (action === 'start' && pool.status?.state === 'failed');

/**
 * Whether an action ends live work, by the pool's kind: a stop always; a
 * drain or a restart only where work runs inside what they stop (Codex).
 *
 * @param {Pick<RunnerPool, 'kind' | 'status'>} pool - The pool
 * @param {string} action - The action
 * @returns {boolean} Whether it ends live work
 */
export const endsLiveWork = (pool, action) => {
  const { endingActions } = runnerKind(pool.kind);

  return endingActions.includes(
    /** @type {any} */ (restarts(pool, action) ? 'restart' : action)
  );
};

/**
 * How many slots hold live work by their kind: all of them, one, or those
 * above a size.
 *
 * @param {string} kind - The pool's kind
 * @param {{ n: number, status?: { state?: string } }[]} slots - Its slots
 * @param {{ slot?: number, above?: number }} [which] - One slot, or the
 * slots above a number
 * @returns {number} The count
 */
export const liveSlots = (kind, slots, which = {}) => {
  const { liveStates } = runnerKind(kind);

  return slots.filter(
    item =>
      (which.slot === undefined || item.n === which.slot) &&
      item.n > (which.above ?? 0) &&
      liveStates.includes(item.status?.state ?? '')
  ).length;
};

/**
 * What ending live work in this many slots does, in the kind's words.
 *
 * @param {Pick<RunnerKind, 'ending'>} kind - The kind
 * @param {number} live - The slots that hold live work
 * @returns {string} The text
 */
export const endingText = (kind, live) =>
  kind.ending.replaceAll('{n}', String(live));

/**
 * Refuses a kind that is off in the runner settings, for adding or
 * starting one of its pools.
 *
 * @param {RunnerKind} kind - The kind
 * @param {RunnersSettings} settings - The runners section
 * @param {string} what - What is refused, for the message
 * @returns {void}
 */
export const requireKindEnabled = (kind, settings, what) => {
  const reason = kind.disabled?.(settings) ?? null;

  if (reason) {
    throw conflict(`${what}: ${reason}`);
  }
};

/**
 * Refuses a secret for a kind that takes none, saying in its words how its
 * units sign in instead.
 *
 * @param {RunnerKind} kind - The kind
 * @param {unknown} secret - The secret given, if any
 * @returns {void}
 */
export const refuseSecret = (kind, secret) => {
  if (kind.secret === null && secret !== undefined) {
    throw invalid(
      `${kind.id} pools take no secret: ${kind.signIn ?? `each ${kind.unit} signs in on its own`}`
    );
  }
};

/**
 * A kind as the API lists it, with what clients need to show and confirm
 * its actions without knowing its id.
 *
 * @param {RunnerKind} kind - The kind
 * @param {RunnersSettings} settings - The runners section
 * @returns {Record<string, unknown>} The kind
 */
export const kindSummary = (kind, settings) => ({
  id: kind.id,
  title: kind.title,
  experimental: kind.experimental,
  shape: kind.shape,
  satellites: kind.satellites ?? false,
  enabled: !kind.disabled?.(settings),
  minVersion: kind.minVersion,
  mcp: kind.mcp,
  unit: kind.unit,
  work: kind.work,
  liveStates: kind.liveStates,
  endingActions: kind.endingActions,
  restartLabel: kind.restartLabel,
  restartForOptions: kind.restartForOptions,
  ending: kind.ending,
  secret: kind.secret,
  removal: kind.removal,
  shrinkResets: kind.shrinkResets,
});
