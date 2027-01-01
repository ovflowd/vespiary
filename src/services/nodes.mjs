import { z } from 'zod';

import {
  CLUSTER_MODES,
  NODE_CAPABILITIES,
  PLATFORM_CAPABILITIES,
  PLATFORM_JOB_PROVIDERS,
  PROVIDER_IDS,
} from '#config/constants.mjs';
import { conflict, invalid, notFound } from '#core/errors.mjs';
import {
  NODE_NAME_MAX,
  registeredNodeName,
  sameNodeName,
} from '#core/node-name.mjs';
import { bindOperations } from '#core/operations.mjs';
import { parseInput } from '#core/validation.mjs';
import { fromFlag, fromJson, num, toFlag, toJson } from '#store/columns.mjs';
import { forUpdate } from '#store/sql.mjs';

import { ACTIVE_STATES_SQL, NODE_JOINED } from './constants.mjs';
import { setValue } from './kv.mjs';
import { assertTokenLive, revokeNodeTokens } from './tokens.mjs';

/** @import { Row } from '#store/types.d.ts' */
/**
 * @import {
 *   Actor,
 *   NodeCapability,
 *   NodeInfo,
 *   NodesService,
 *   ServiceDeps,
 * } from './types.d.ts'
 */
/** @import { BoundOperations } from './types.d.ts' */

const nodeLabels = z.array(z.string().min(1).max(64)).max(32);

export const labelChangeSchema = z.strictObject({ labels: nodeLabels });

const registerNodeSchema = z.strictObject({
  id: z.string().min(1).max(100),
  name: z.string().min(1).max(NODE_NAME_MAX),
  nameFromHost: z.boolean().optional(),
  address: z.string().min(1).max(500).nullable().optional(),
  role: z.enum(CLUSTER_MODES),
  // A satellite's count only the first time: they decide which jobs it gets.
  labels: nodeLabels.default([]),
  capacity: z.number().int().min(0).nullable().optional(),
  version: z.string().min(1).max(64),
  platform: z.string().min(1).max(32).nullable().optional(),
  // Only used the first time the node registers: the store keeps the set
  // after that, like the drain flag.
  capabilities: z
    .array(z.enum(NODE_CAPABILITIES))
    .max(NODE_CAPABILITIES.length)
    .nullable()
    .optional(),
});

const capabilityList = z
  .array(z.enum(NODE_CAPABILITIES))
  .max(NODE_CAPABILITIES.length)
  .default([]);

export const capabilityChangeSchema = z.strictObject({
  enable: capabilityList,
  disable: capabilityList,
});

/**
 * The capabilities a platform can serve. An unknown platform (a node that
 * registered before nodes reported theirs) is not held back.
 *
 * @param {string | null | undefined} platform - `process.platform`, if known
 * @returns {readonly NodeCapability[]} What it can serve
 */
export const supportedCapabilities = platform => {
  if (!platform) {
    return NODE_CAPABILITIES;
  }

  return Object.hasOwn(PLATFORM_CAPABILITIES, platform)
    ? PLATFORM_CAPABILITIES[
        /** @type {keyof typeof PLATFORM_CAPABILITIES} */ (platform)
      ]
    : [];
};

/**
 * Whether a node on a platform runs jobs of a provider at all, given the
 * `agents` capability: macOS runs local models only. An unknown platform (a
 * node that registered before nodes reported theirs) is not held back.
 *
 * @param {string | null | undefined} platform - `process.platform`, if known
 * @param {string} provider - The provider id
 * @returns {boolean} True when it may run the provider's jobs
 */
export const runsProviderJobs = (platform, provider) => {
  if (!platform) {
    return /** @type {readonly string[]} */ (PROVIDER_IDS).includes(provider);
  }

  const providers = Object.hasOwn(PLATFORM_JOB_PROVIDERS, platform)
    ? PLATFORM_JOB_PROVIDERS[
        /** @type {keyof typeof PLATFORM_JOB_PROVIDERS} */ (platform)
      ]
    : [];

  return /** @type {readonly string[]} */ (providers).includes(provider);
};

/**
 * Sorts capabilities into their canonical order and drops repeats, so a set
 * compares and reads the same however it was given.
 *
 * @param {Iterable<NodeCapability>} capabilities - The capabilities
 * @returns {NodeCapability[]} The sorted set
 */
const ordered = capabilities => {
  const set = new Set(capabilities);

  return NODE_CAPABILITIES.filter(capability => set.has(capability));
};

/**
 * The capabilities a node starts with: what it declared, or `agents` on
 * Linux (or a node that reports no platform), limited to what the platform
 * can serve so a node never registers with one it could not honour. A Mac
 * runs jobs only when its config asks: they run as its daemon's user.
 *
 * @param {NodeCapability[] | null | undefined} declared - From its config
 * @param {string | null | undefined} platform - `process.platform`
 * @returns {NodeCapability[]} The starting set
 */
export const initialCapabilities = (declared, platform) => {
  const supported = new Set(supportedCapabilities(platform));
  /** @type {NodeCapability[]} */
  const fallback = !platform || platform === 'linux' ? ['agents'] : [];
  const wanted = declared ?? fallback;

  return ordered(wanted.filter(capability => supported.has(capability)));
};

/**
 * Whether a node runs agent jobs.
 *
 * @param {Pick<NodeInfo, 'capabilities'> | Row} node - The node or its stored row
 * @returns {boolean} True when it has the `agents` capability
 */
export const runsAgents = node =>
  fromJson(node.capabilities, ['agents']).includes('agents');

const appliedJobs = z.object({
  applied: z.object({ jobs: z.number().int().min(0).max(1000) }),
});

/**
 * The number of jobs the dashboard set for a node, as the node says it runs
 * with it.
 *
 * @param {Pick<NodeInfo, 'stats'>} node - The node
 * @returns {number | undefined} It, when one is in force
 */
export const dashboardJobs = node =>
  appliedJobs.safeParse(node.stats?.nodeLimits).data?.applied.jobs;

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
  capabilities: ordered(fromJson(row.capabilities, ['agents'])),
  platform: row.platform ?? null,
  supported: [...supportedCapabilities(row.platform)],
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
 * @param {{ lock?: boolean }} [options] - Lock the row inside a transaction
 * @returns {Promise<NodeInfo>} The node
 */
const get = async ({ store }, id, options = {}) => {
  const lock = options.lock ? forUpdate(store) : '';
  const row = await store.get(`SELECT * FROM nodes WHERE id = ?${lock}`, [id]);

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
export const list = async ({ store }) => {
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
 * Makes leasing for a node, joining it with a token and removing it wait for
 * each other, until the transaction ends. sqlite's BEGIN IMMEDIATE already
 * does that.
 *
 * @param {ServiceDeps['store']} store - The store, in a transaction
 * @param {string} nodeId - The node
 * @returns {Promise<void>}
 */
export const lockNodeLeases = async (store, nodeId) => {
  if (store.driver === 'postgres') {
    await store.get(
      "SELECT pg_advisory_xact_lock(hashtext('vespiary.lease:' || ?))",
      [nodeId]
    );
  }
};

/**
 * Refuses a join let in before its node was removed, which must not bring the
 * node back: removal revokes the token under the lock taken here.
 *
 * @param {ServiceDeps} deps - The store and clock, in a transaction
 * @param {string} nodeId - The node joining
 * @param {string} tokenId - The token it joins with
 * @returns {Promise<void>}
 */
const assertStillAdmitted = async (deps, nodeId, tokenId) => {
  await lockNodeLeases(deps.store, nodeId);
  await assertTokenLive(deps, tokenId);
};

/**
 * Writes down that a node was added, in its transaction. When matters: a node
 * added under the id of a removed one is another node, and what that one ran is
 * not told to it.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {number} at - When
 * @param {Record<string, unknown> & { nodeId: string }} node - What the event
 * says of the node
 * @returns {Promise<void>}
 */
const recordJoin = async (deps, at, node) => {
  await setValue(deps, {
    namespace: NODE_JOINED,
    key: node.nodeId,
    value: at,
  });
  await deps.tx.append('node.joined', { kind: 'node', id: node.nodeId }, node);
};

/**
 * Writes what a registered node says of itself at a later start. A satellite
 * keeps its labels: one that was taken over would otherwise label itself into
 * other projects' jobs and their Git logins.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {z.output<typeof registerNodeSchema>} data - What the node sent
 * @param {{ name: string, satellite: boolean }} stored - The name it gets, and
 * whether it joins with a token
 * @returns {Promise<void>}
 */
const restart = async ({ store, clock }, data, { name, satellite }) => {
  const now = clock.now();
  // An older node reports no platform; keep what an earlier start said.
  await store.run(
    `UPDATE nodes SET name = ?, address = ?, role = ?, labels = COALESCE(?, labels), capacity = ?, version = ?,
       started_at = ?, last_seen_at = ?, platform = COALESCE(?, platform) WHERE id = ?`,
    [
      name,
      data.address ?? null,
      data.role,
      satellite ? null : toJson(data.labels),
      data.capacity ?? null,
      data.version,
      now,
      now,
      data.platform ?? null,
      data.id,
    ]
  );
};

/**
 * Upserts a node on (re)start. Keeps the draining flag across restarts and
 * emits `node.joined` the first time. The stored name can differ from the one
 * sent, which may mean another node.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {z.input<typeof registerNodeSchema>} input - The node's identity
 * and capabilities
 * @param {{ tokenId?: string | null }} [join] - The token a satellite joins
 * with, which must still be live
 * @returns {Promise<NodeInfo>} The node
 */
const register = async (deps, input, { tokenId } = {}) => {
  const { store, tx, clock } = deps;
  const data = parseInput(registerNodeSchema, input, 'node');
  const platform = data.platform ?? null;
  const fields = [
    data.address ?? null,
    data.role,
    toJson(data.labels),
    data.capacity ?? null,
    data.version,
  ];

  await tx.run(async () => {
    // First, so that a join waiting for this node holds up no other node's.
    if (tokenId) {
      await assertStillAdmitted(deps, data.id, tokenId);
    }

    // SQLite already serializes writes. Two PostgreSQL members can otherwise
    // both pick the same free name before either one inserts it.
    if (store.driver === 'postgres') {
      await store.get(
        "SELECT pg_advisory_xact_lock(hashtext('vespiary.nodes'))"
      );
    }

    const now = clock.now();
    const rows = await store.all('SELECT id, name FROM nodes');
    const existing = rows.find(row => row.id === data.id);
    const others = rows
      .filter(row => row.id !== data.id)
      .map(row => ({ id: String(row.id), name: String(row.name) }));
    const name = registeredNodeName(data.name, {
      id: data.id,
      held: existing && String(existing.name),
      fromHost: data.nameFromHost,
      others,
    });

    if (existing) {
      await restart(deps, data, { name, satellite: Boolean(tokenId) });

      return;
    }

    const namesake = others.find(node => sameNodeName(node.name, data.id));

    if (namesake) {
      throw conflict(
        `node id ${data.id} is the name of node ${namesake.id}: rename that node first`
      );
    }

    const capabilities = initialCapabilities(data.capabilities, platform);

    await store.run(
      `INSERT INTO nodes (name, address, role, labels, capacity, version, started_at, last_seen_at, id, draining,
         stats, capabilities, platform) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '{}', ?, ?)`,
      [name, ...fields, now, now, data.id, toJson(capabilities), platform]
    );
    const { id: nodeId, role } = data;
    await recordJoin(deps, now, { nodeId, name, role, capabilities });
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
    // FOR UPDATE: whether this changes anything is told from this read.
    const node = await get(deps, id, { lock: true });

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
 * Switches capabilities of a node on or off. Refuses one its platform cannot
 * serve, and a capability both enabled and disabled in the same change.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @param {string} id - The node id
 * @param {z.input<typeof capabilityChangeSchema>} change - What to enable and
 * what to disable
 * @param {Actor} actor - Who asked
 * @returns {Promise<NodeInfo>} The node
 */
const setCapabilities = async (deps, id, change, actor) => {
  const { enable, disable } = parseInput(
    capabilityChangeSchema,
    change,
    'capabilities'
  );
  const both = enable.filter(capability => disable.includes(capability));

  if (both.length > 0) {
    throw invalid(`cannot both enable and disable ${both.join(', ')}`);
  }

  await deps.tx.run(async () => {
    // FOR UPDATE: the whole list is written back, built on this one.
    const node = await get(deps, id, { lock: true });
    const supported = supportedCapabilities(node.platform);
    const unsupported = enable.filter(
      capability => !supported.includes(capability)
    );

    if (unsupported.length > 0) {
      throw conflict(
        `node ${node.name} (${node.platform}) cannot serve ${unsupported.join(', ')}`
      );
    }

    const next = ordered(
      [...node.capabilities, ...enable].filter(
        capability => !disable.includes(capability)
      )
    );

    if (next.join(',') === node.capabilities.join(',')) {
      return;
    }

    await deps.store.run('UPDATE nodes SET capabilities = ? WHERE id = ?', [
      toJson(next),
      id,
    ]);
    await deps.tx.append(
      'node.capabilities',
      { kind: 'node', id },
      {
        nodeId: id,
        capabilities: next,
        previous: node.capabilities,
        by: actor.by,
      }
    );
  });

  return get(deps, id);
};

/**
 * Sets the labels of a satellite, which it cannot do itself after its first
 * join. Any other node leases with its own `cluster.labels` and writes them
 * again at each start, so a change here would only look as if it had worked.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @param {string} id - The node id
 * @param {z.input<typeof labelChangeSchema>} change - Every label it has from
 * now on
 * @returns {Promise<NodeInfo>} The node
 * @throws {VespiaryError} `E_CONFLICT` for a node that is no satellite
 */
const setLabels = async (deps, id, change) => {
  const { labels } = parseInput(labelChangeSchema, change, 'labels');

  await deps.tx.run(async () => {
    const node = await get(deps, id, { lock: true });
    if (node.role !== 'satellite') {
      throw conflict(
        `${node.name} takes its labels from its own cluster.labels: change them there and restart it`
      );
    }
    await deps.store.run('UPDATE nodes SET labels = ? WHERE id = ?', [
      toJson(labels),
      id,
    ]);
    await deps.tx.changed('node');
  });

  return get(deps, id);
};

/**
 * Forgets a node and revokes its tokens, or it would join again the next
 * time it starts. Refuses while it still holds leased or running jobs: drain
 * it or let reclaim requeue them first.
 *
 * @param {ServiceDeps} deps - The store, transactor, clock and event bus
 * @param {string} id - The node id
 * @param {Actor} actor - Who asked
 * @returns {Promise<number>} How many tokens were revoked: none for a node
 * that shares this store
 */
const remove = (deps, id, actor) =>
  deps.tx.run(async () => {
    // A lease that came first is counted below, and a satellite's that comes
    // after finds no node and is refused.
    await lockNodeLeases(deps.store, id);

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

    return revokeNodeTokens(deps, id);
  });

/**
 * The cluster's nodes: registration, heartbeats, draining and capabilities.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @returns {BoundOperations<{ get: typeof get, list: typeof list, held: typeof
 * held, register: typeof register, heartbeat: typeof heartbeat, setDraining:
 * typeof setDraining, setCapabilities: typeof setCapabilities, setLabels:
 * typeof setLabels, remove: typeof remove }>} The node operations.
 */
export const createNodesService = deps =>
  bindOperations(deps, {
    get,
    list,
    held,
    register,
    heartbeat,
    setDraining,
    setCapabilities,
    setLabels,
    remove,
  });
