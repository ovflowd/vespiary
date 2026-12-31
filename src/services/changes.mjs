import { randomUUID } from 'node:crypto';

import { setValue } from './kv.mjs';

/** @import { ServiceDeps, TransactorDeps } from './types.d.ts' */

/** The areas an open page follows; audited actions start with their name. */
export const CHANGE_AREAS = Object.freeze([
  'account',
  'auth',
  'catalog',
  'group',
  'integration',
  'memory',
  'models',
  'node',
  'person',
  'project',
  'standing-approval',
  'task',
  'token',
  'updates',
  'usage',
]);

const NAMESPACE = 'changes';

/** @typedef {{ area: string, nodeId: string, remote?: boolean }} Change */

/**
 * Puts a signal on the bus, and only there: with no row there is no id to
 * resume from.
 *
 * @param {TransactorDeps} deps - The bus and the clock
 * @param {Change} change - The change
 * @returns {void}
 */
const send = ({ events, clock }, { area, nodeId, remote }) =>
  events.emit('data.changed', {
    id: /** @type {any} */ (undefined),
    at: clock.now(),
    type: 'data.changed',
    nodeId,
    subjectKind: null,
    subjectId: null,
    data: { area },
    remote,
  });

/**
 * The least time between two signals of `usage`: every running job reports
 * some, and a page that shows it adds up weeks of it again.
 */
const USAGE_GAP_MS = 5000;

/**
 * The buses that sent a usage signal a moment ago, each with the latest change
 * since.
 *
 * @type {WeakMap<TransactorDeps['events'], { latest?: Change }>}
 */
const gaps = new WeakMap();

/**
 * Sends a usage signal at once, or at the end of the gap after the last one.
 *
 * @param {TransactorDeps} deps - The bus and the clock
 * @param {Change} change - The change
 * @returns {void}
 */
const emitUsage = (deps, change) => {
  const running = gaps.get(deps.events);

  if (running) {
    running.latest = change;

    return;
  }

  /** @type {{ latest?: Change }} */
  const gap = {};
  gaps.set(deps.events, gap);
  send(deps, change);
  setTimeout(() => {
    gaps.delete(deps.events);

    if (gap.latest) {
      emitUsage(deps, gap.latest);
    }
  }, USAGE_GAP_MS).unref();
};

/**
 * Tells open dashboards that something in an area changed, so they read it
 * again.
 *
 * @param {TransactorDeps} deps - The bus and the clock
 * @param {Change} change - What changed, on which node, and whether that is
 * another one
 * @returns {void}
 */
export const emitChange = (deps, change) => {
  if (change.area === 'usage') {
    emitUsage(deps, change);
  } else if (CHANGE_AREAS.includes(change.area)) {
    send(deps, change);
  }
};

/**
 * Leaves a mark for the other members of a cluster (`emitRemoteChanges`). The
 * last one per area is enough: whoever writes over another member's mark
 * signals its own change after that member's was committed.
 *
 * @param {TransactorDeps} deps - The store, this node's id and the clock
 * @param {string} area - What changed
 * @returns {Promise<void>}
 */
export const markChange = (deps, area) =>
  // Only sealing a value needs the master key, which the transactor lacks.
  setValue(/** @type {ServiceDeps} */ (deps), {
    namespace: NAMESPACE,
    key: area,
    value: { nodeId: deps.nodeId, change: randomUUID() },
  });

/**
 * Signals here the areas other members changed since the last read.
 *
 * @param {TransactorDeps} deps - The store, the bus and this node's id
 * @param {Map<string, string> | null} seen - The marks of the last read, null
 * on the first, which signals nothing
 * @returns {Promise<Map<string, string>>} The marks now
 */
export const emitRemoteChanges = async (deps, seen) => {
  const rows = await deps.store.all(
    'SELECT key, value FROM kv WHERE namespace = ?',
    [NAMESPACE]
  );

  for (const { key, value } of rows) {
    const { nodeId } = JSON.parse(value);

    if (seen && seen.get(key) !== value && nodeId !== deps.nodeId) {
      emitChange(deps, { area: key, nodeId, remote: true });
    }
  }

  return new Map(rows.map(({ key, value }) => [key, value]));
};
