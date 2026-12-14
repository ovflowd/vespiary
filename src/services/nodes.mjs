import { z } from 'zod';

import { CLUSTER_MODES } from '#config/constants.mjs';
import { conflict, notFound } from '#core/errors.mjs';

import { ACTIVE_STATES_SQL } from './constants.mjs';
import {
  bindOperations,
  fromFlag,
  fromJson,
  num,
  parseInput,
  toFlag,
  toJson,
} from './utils.mjs';

/** @import { Row } from '#store/types.d.ts' */
/**
 * @import {
 *   Actor,
 *   NodeInfo,
 *   NodesService,
 *   ServiceDeps,
 * } from './types.d.ts'
 */

export const registerNodeSchema = z.strictObject({
  id: z.string().min(1).max(100),
  name: z.string().min(1).max(64),
  address: z.string().min(1).max(500).nullable().optional(),
  role: z.enum(CLUSTER_MODES),
  labels: z.array(z.string().min(1).max(64)).max(32).default([]),
  capacity: z.number().int().min(0).nullable().optional(),
  version: z.string().min(1).max(64),
});

/**
 * Maps a `nodes` row.
 *
 * @param {Row} row - The row
 * @returns {NodeInfo} The node
 */
const toNode = row => ({
  id: row.id,
  name: row.name,
  address: row.address ?? null,
  role: row.role,
  labels: fromJson(row.labels, []),
  capacity: num(row.capacity),
  draining: fromFlag(row.draining),
  version: row.version,
  startedAt: Number(row.started_at),
  lastSeenAt: Number(row.last_seen_at),
  stats: fromJson(row.stats, {}),
});

/**
 * A cluster node by id, with its last heartbeat and drain state.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The node id
 * @returns {Promise<NodeInfo>} The node
 */
const get = async ({ store }, id) => {
  const row = await store.get('SELECT * FROM nodes WHERE id = ?', [id]);

  if (!row) {
    throw notFound(`node ${id} not found`);
  }

  return toNode(row);
};

/**
 * Lists every node, by name.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<NodeInfo[]>} The nodes
 */
const list = async ({ store }) => {
  const rows = await store.all('SELECT * FROM nodes ORDER BY name, id');

  return rows.map(toNode);
};

/**
 * How many jobs each node holds (leased or running).
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<Map<string, number>>} Counts by node id; a node holding
 * none is left out
 */
const held = async ({ store }) => {
  const rows = await store.all(
    `SELECT lease_node, COUNT(*) AS n FROM jobs WHERE lease_node IS NOT NULL AND state IN ${ACTIVE_STATES_SQL}
     GROUP BY lease_node`
  );

  return new Map(rows.map(row => [String(row.lease_node), Number(row.n)]));
};

/**
 * Upserts a node on (re)start. Keeps the draining flag across restarts and
 * emits `node.joined` the first time.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {z.input<typeof registerNodeSchema>} input - The node's identity
 * and capabilities
 * @returns {Promise<NodeInfo>} The node
 */
const register = async (deps, input) => {
  const { store, tx, clock } = deps;
  const data = parseInput(registerNodeSchema, input, 'node');
  const fields = [
    data.name,
    data.address ?? null,
    data.role,
    toJson(data.labels),
    data.capacity ?? null,
    data.version,
  ];

  await tx.run(async () => {
    const now = clock.now();
    const existing = await store.get('SELECT id FROM nodes WHERE id = ?', [
      data.id,
    ]);

    if (existing) {
      await store.run(
        `UPDATE nodes SET name = ?, address = ?, role = ?, labels = ?, capacity = ?, version = ?, started_at = ?,
           last_seen_at = ? WHERE id = ?`,
        [...fields, now, now, data.id]
      );

      return;
    }

    await store.run(
      `INSERT INTO nodes (name, address, role, labels, capacity, version, started_at, last_seen_at, id, draining,
         stats) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '{}')`,
      [...fields, now, now, data.id]
    );
    await tx.append(
      'node.joined',
      { kind: 'node', id: data.id },
      { nodeId: data.id, name: data.name, role: data.role }
    );
  });

  return get(deps, data.id);
};

/**
 * Notes that a node is alive, with its latest stats.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} id - The node id
 * @param {{ stats?: Record<string, unknown> }} [update] - Stats to store
 * @returns {Promise<void>}
 */
const heartbeat = async ({ store, clock }, id, update = {}) => {
  const [sql, params] =
    update.stats === undefined
      ? ['UPDATE nodes SET last_seen_at = ? WHERE id = ?', [clock.now(), id]]
      : [
          'UPDATE nodes SET last_seen_at = ?, stats = ? WHERE id = ?',
          [clock.now(), toJson(update.stats), id],
        ];
  const result = await store.run(sql, params);

  if (result.changes === 0) {
    throw notFound(`node ${id} not found`);
  }
};

/**
 * Starts or stops draining a node: a draining node leases no new jobs.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} id - The node id
 * @param {boolean} draining - Whether to drain
 * @param {Actor} actor - Who asked
 * @returns {Promise<NodeInfo>} The node
 */
const setDraining = async (deps, id, draining, actor) => {
  await deps.tx.run(async () => {
    const node = await get(deps, id);

    await deps.store.run('UPDATE nodes SET draining = ? WHERE id = ?', [
      toFlag(draining),
      id,
    ]);

    if (node.draining !== draining) {
      await deps.tx.append(
        'node.draining',
        { kind: 'node', id },
        { nodeId: id, draining, by: actor.by }
      );
    }
  });

  return get(deps, id);
};

/**
 * Forgets a node. Refuses while it still holds leased or running jobs: drain
 * it or let reclaim requeue them first.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @param {string} id - The node id
 * @param {Actor} actor - Who asked
 * @returns {Promise<void>}
 */
const remove = (deps, id, actor) =>
  deps.tx.run(async () => {
    const node = await get(deps, id);
    const active = await deps.store.get(
      `SELECT COUNT(*) AS n FROM jobs WHERE lease_node = ? AND state IN ${ACTIVE_STATES_SQL}`,
      [id]
    );

    if (Number(active?.n) > 0) {
      throw conflict(`node ${node.name} still holds ${active?.n} job(s)`);
    }

    await deps.store.run('DELETE FROM nodes WHERE id = ?', [id]);
    await deps.tx.append(
      'node.left',
      { kind: 'node', id },
      { nodeId: id, name: node.name, by: actor.by }
    );
  });

/**
 * The cluster's nodes: registration, heartbeats and draining.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @returns The nodes service
 */
export const createNodesService = deps =>
  bindOperations(deps, {
    get,
    list,
    held,
    register,
    heartbeat,
    setDraining,
    remove,
  });
