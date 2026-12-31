import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, invalid, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { bindOperations } from '#core/operations.mjs';
import { scrubRecord } from '#core/scrub.mjs';
import { parseInput } from '#core/validation.mjs';
import { DESIRED_STATES } from '#runners/constants.mjs';
import { kindOptions, runnerKind } from '#runners/kinds.mjs';
import { slotScope } from '#runners/slot-token.mjs';
import { fromFlag, fromJson, num, toFlag, toJson } from '#store/columns.mjs';
import { forUpdate } from '#store/sql.mjs';

import { accountRef } from './git-profiles.mjs';
import { addPoolSchema, updatePoolSchema } from './runner-schemas.mjs';
import {
  listSlots,
  recordSlotStatus,
  setSlotToken,
  slotsInUse,
} from './runner-slots.mjs';
import { assertStopped, believable, doubtStopped } from './runner-stopped.mjs';
import {
  exposure,
  holdJob,
  inbox,
  pruneMessages,
  sendMessage,
  repairHeldJobs,
  settleHeldJobs,
} from './runner-work.mjs';
import { refToId } from './secrets.mjs';

/** @import { z } from 'zod' */
/** @import { Row } from '#store/types.d.ts' */
/**
 * @import {
 *   DesiredState,
 *   PoolStatus,
 *   RunnerPool,
 *   RunnerSlot,
 *   SlotStatus,
 * } from '#runners/types.d.ts'
 */
/**
 * @import {
 *   ApprovalsService,
 *   QueueService,
 *   RunnersDeps,
 *   SecretsService,
 *   ServiceDeps,
 * } from './types.d.ts'
 */
/** @import { BoundOperations } from './types.d.ts' */

/**
 * Maps a `runner_pools` row.
 *
 * @param {Row} row - The row
 * @returns {RunnerPool} The pool, without its secret
 */
const toPool = row => ({
  id: row.id,
  nodeId: row.node_id,
  kind: row.kind,
  name: row.name,
  desired: row.desired,
  instances: Number(row.instances),
  label: row.label ?? null,
  mcpEnabled: fromFlag(row.mcp_enabled),
  options: fromJson(row.options, {}),
  hasSecret: Boolean(row.secret_ref),
  secretVersion: Number(row.secret_version),
  restartGeneration: Number(row.restart_generation),
  status: { state: 'unknown', ...scrubRecord(fromJson(row.status, {})) },
  observedAt: num(row.observed_at),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
});

/**
 * Appends `runner.updated` for a pool, inside the caller's transaction.
 *
 * @param {ServiceDeps} deps - The transactor
 * @param {string} poolId - The pool
 * @param {Record<string, unknown>} data - What changed
 * @returns {Promise<void>}
 */
const changed = async ({ tx }, poolId, data) => {
  await tx.append(
    'runner.updated',
    { kind: 'runner', id: poolId },
    {
      poolId,
      ...data,
    }
  );
};

/**
 * Reads the raw row of a pool by id or name.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} idOrName - The pool id or name
 * @param {string} [lock] - What `forUpdate` appends inside a transaction
 * @returns {Promise<Row>} The row
 */
const poolRow = async ({ store }, idOrName, lock = '') => {
  const row = await store.get(
    `SELECT * FROM runner_pools WHERE id = ? OR name = ?${lock}`,
    [idOrName, idOrName]
  );

  if (!row) {
    throw notFound(`runner pool ${idOrName} not found`);
  }

  return row;
};

/**
 * A pool by id or name.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} idOrName - The pool id or name
 * @returns {Promise<RunnerPool>} The pool
 */
const getPool = async (deps, idOrName) => {
  const row = await poolRow(deps, idOrName);

  return toPool(row);
};

/**
 * Lists pools, by name, optionally of one node.
 *
 * @param {ServiceDeps} deps - The store
 * @param {{ nodeId?: string }} [query] - Only this node's pools
 * @returns {Promise<RunnerPool[]>} The pools
 */
const listPools = async ({ store }, query = {}) => {
  const [sql, params] = query.nodeId
    ? [
        'SELECT * FROM runner_pools WHERE node_id = ? ORDER BY name',
        [query.nodeId],
      ]
    : ['SELECT * FROM runner_pools ORDER BY name', []];
  const rows = await store.all(sql, params);

  return rows.map(toPool);
};

/**
 * Makes sure slots 1..`instances` have rows; rows above stay, so a slot
 * still busy when the pool shrinks keeps its status until it is done.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} poolId - The pool id
 * @param {number} instances - How many slots the pool uses
 * @returns {Promise<void>}
 */
const ensureSlots = async ({ store }, poolId, instances) => {
  for (let n = 1; n <= instances; n++) {
    await store.run(
      `INSERT INTO runner_slots (pool_id, n, desired, status) VALUES (?, ?, 'running', '{}')
       ON CONFLICT (pool_id, n) DO NOTHING`,
      [poolId, n]
    );
  }
};

/**
 * The node a new pool goes on. A satellite takes only kinds the primary can
 * drive over its tunnel.
 *
 * @param {RunnersDeps} deps - The store
 * @param {{ node: string, kind: string }} data - The node and the kind
 * @returns {Promise<Row>} The node's id and name
 */
const poolNode = async ({ store }, data) => {
  const node = await store.get(
    'SELECT id, name, role FROM nodes WHERE id = ?',
    [data.node]
  );

  if (!node) {
    throw notFound(`node ${data.node} not found`);
  }

  if (node.role === 'satellite' && !runnerKind(data.kind).satellites) {
    throw conflict(
      `${data.kind} pools run on the primary and members only: ${node.name} is a satellite (GitHub Actions pools can run there)`
    );
  }

  return node;
};

/**
 * The git account a GitHub pool is given, by id: `withAccount` looked it up.
 *
 * @param {{ options?: Record<string, unknown> }} data - The pool's new fields
 * @returns {string | undefined} The account, if one is given
 */
const givenAccount = ({ options }) =>
  typeof options?.account === 'string' ? options.account : undefined;

/**
 * Adds a pool on a node, in desired state `stopped` until an admin starts it.
 * The environment secret goes into the secrets store; the pool keeps a ref.
 *
 * @param {RunnersDeps} deps - The store, transactor, clock and secrets
 * @param {z.input<typeof addPoolSchema>} input - The pool
 * @returns {Promise<RunnerPool>} The pool
 */
const addPool = async (deps, input) => {
  const { store, tx, clock } = deps;
  const data = parseInput(addPoolSchema, input, 'runner pool');
  const options = kindOptions(data.kind, data.options);
  const kind = runnerKind(data.kind);

  if (data.secret) {
    kind.checkSecret?.(data.secret);
  }

  const node = await poolNode(deps, data);

  // People copy commands with the pool's name, and a node chooses its own.
  const plainNode = node.name.replaceAll(/[^\w.-]+/g, '-');
  const name = data.name ?? `${data.kind}-${plainNode}`.slice(0, 63);
  const id = newId(ID_PREFIX.runnerPool);

  await tx.run(async () => {
    const taken = await store.get(
      'SELECT id FROM runner_pools WHERE name = ? OR (node_id = ? AND kind = ?)',
      [name, data.node, data.kind]
    );

    if (taken) {
      throw conflict(
        `a runner pool named ${name}, or of kind ${data.kind} on this node, exists`
      );
    }

    await accountRef(deps, givenAccount(data));

    let secretRef = null;

    if (data.secret) {
      const secret = await deps.secretsService.create(
        {
          kind: 'runner-environment',
          label: `runner pool ${name}`,
          value: data.secret,
        },
        'owned'
      );

      secretRef = secret.ref;
    }

    const now = clock.now();

    await store.run(
      `INSERT INTO runner_pools (id, node_id, kind, name, desired, instances, label, mcp_enabled, options,
         secret_ref, secret_version, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'stopped', ?, ?, ?, ?, ?, ?, '{}', ?, ?)`,
      [
        id,
        data.node,
        data.kind,
        name,
        data.instances,
        data.label ?? null,
        toFlag(kind.mcp && data.mcp),
        toJson(options),
        secretRef,
        secretRef ? 1 : 0,
        now,
        now,
      ]
    );
    await ensureSlots(deps, id, data.instances);
    await changed(deps, id, { change: 'added' });
  });

  return getPool(deps, id);
};

/**
 * Changes a pool's size, label, MCP access or kind options. Options merge
 * into the stored ones; one set to null takes its default again.
 *
 * @param {RunnersDeps} deps - The store, transactor and clock
 * @param {string} idOrName - The pool
 * @param {z.input<typeof updatePoolSchema>} patch - What to change
 * @returns {Promise<RunnerPool>} The pool
 */
const updatePool = async (deps, idOrName, patch) => {
  const data = parseInput(updatePoolSchema, patch, 'runner pool');

  const id = await deps.tx.run(async () => {
    // FOR UPDATE: what the patch leaves out is written back as read here.
    const row = await poolRow(deps, idOrName, forUpdate(deps.store));
    const pool = toPool(row);
    const options =
      data.options === undefined
        ? pool.options
        : kindOptions(pool.kind, { ...pool.options, ...data.options });
    const instances = data.instances ?? pool.instances;

    runnerKind(pool.kind).checkChange?.(pool, options);
    await accountRef(deps, givenAccount(data));

    await deps.store.run(
      `UPDATE runner_pools SET instances = ?, label = ?, mcp_enabled = ?, options = ?, updated_at = ?
       WHERE id = ?`,
      [
        instances,
        data.label === undefined ? pool.label : data.label,
        toFlag(runnerKind(pool.kind).mcp && (data.mcp ?? pool.mcpEnabled)),
        toJson(options),
        deps.clock.now(),
        pool.id,
      ]
    );
    await ensureSlots(deps, pool.id, instances);
    await changed(deps, pool.id, { change: 'updated' });

    return pool.id;
  });

  return getPool(deps, id);
};

/**
 * Sets the desired state of a pool, or of one slot. A restart bumps the
 * pool's generation, which the node's reconciler applies once.
 *
 * @param {RunnersDeps} deps - The store, transactor and clock
 * @param {string} idOrName - The pool
 * @param {{ desired?: DesiredState, slot?: number | null,
 * restart?: boolean }} change - The new state, the slot, or a restart
 * @returns {Promise<RunnerPool>} The pool
 */
const setDesired = async (deps, idOrName, change) => {
  const pool = await getPool(deps, idOrName);
  const desired = change.desired;

  if (desired !== undefined && !DESIRED_STATES.includes(desired)) {
    throw invalid(`unknown desired state ${desired}`);
  }

  await deps.tx.run(async () => {
    const now = deps.clock.now();

    if (!change.slot && (change.restart || desired === 'running')) {
      const row = await poolRow(deps, pool.id, forUpdate(deps.store));
      await doubtStopped(deps, row);
    }

    if (change.slot) {
      const result = await deps.store.run(
        'UPDATE runner_slots SET desired = ? WHERE pool_id = ? AND n = ?',
        [desired ?? 'running', pool.id, change.slot]
      );

      if (result.changes === 0) {
        throw notFound(`pool ${pool.name} has no slot ${change.slot}`);
      }
    } else if (change.restart) {
      await deps.store.run(
        `UPDATE runner_pools SET restart_generation = restart_generation + 1, desired = 'running', updated_at = ?
         WHERE id = ?`,
        [now, pool.id]
      );
    } else if (desired) {
      await deps.store.run(
        'UPDATE runner_pools SET desired = ?, updated_at = ? WHERE id = ?',
        [desired, now, pool.id]
      );
    }

    await changed(deps, pool.id, {
      change: change.restart ? 'restart' : 'desired',
      desired: desired ?? null,
      slot: change.slot ?? null,
    });
  });

  return getPool(deps, pool.id);
};

/**
 * Replaces a pool's environment secret and bumps its version, so the
 * reconciler rewrites the orchestrator's copy.
 *
 * @param {RunnersDeps} deps - The store, transactor, clock and secrets
 * @param {string} idOrName - The pool
 * @param {string} value - The new secret
 * @returns {Promise<RunnerPool>} The pool
 */
const setSecret = async (deps, idOrName, value) => {
  const pool = await getPool(deps, idOrName);

  runnerKind(pool.kind).checkSecret?.(value);

  await deps.tx.run(async () => {
    const row = await poolRow(deps, pool.id, forUpdate(deps.store));
    const ref = await deps.secretsService.replace(row.secret_ref ?? null, {
      user: { table: 'runner_pools', id: pool.id },
      kind: 'runner-environment',
      label: `runner pool ${pool.name}`,
      value,
    });

    await deps.store.run(
      `UPDATE runner_pools SET secret_ref = ?, secret_version = secret_version + 1, updated_at = ? WHERE id = ?`,
      [ref, deps.clock.now(), pool.id]
    );
    await changed(deps, pool.id, { change: 'secret' });
  });

  return getPool(deps, pool.id);
};

/**
 * The plaintext environment secret of a pool, for the reconciler of its
 * node only.
 *
 * @param {RunnersDeps} deps - The store and secrets
 * @param {string} poolId - The pool id
 * @returns {Promise<string | null>} The secret, or null when none is set
 */
const revealSecret = async (deps, poolId) => {
  const row = await poolRow(deps, poolId);

  return deps.secretsService.resolve(row.secret_ref ?? null);
};

/**
 * Deletes a stopped pool, its slots and its messages, and offers its secret
 * for deletion.
 *
 * @param {RunnersDeps} deps - The store, transactor and secrets
 * @param {string} idOrName - The pool
 * @param {{ deleteSecret?: boolean }} [options] - Also delete the secret
 * @returns {Promise<{ tokenScopes: string[] }>} The token scopes to revoke
 */
const removePool = (deps, idOrName, options = {}) =>
  deps.tx.run(async () => {
    // FOR UPDATE: a start meanwhile is seen, or finds the pool gone.
    const row = await poolRow(deps, idOrName, forUpdate(deps.store));
    const pool = toPool(row);

    const node = await deps.store.get('SELECT id FROM nodes WHERE id = ?', [
      pool.nodeId,
    ]);

    assertStopped(pool, Boolean(node));

    const slots = await listSlots(deps, pool.id);

    for (const sql of [
      'DELETE FROM runner_slots WHERE pool_id = ?',
      'DELETE FROM runner_messages WHERE pool_id = ?',
      'DELETE FROM runner_pools WHERE id = ?',
    ]) {
      await deps.store.run(sql, [pool.id]);
    }

    if (options.deleteSecret && row.secret_ref) {
      await deps.secretsService.release(refToId(String(row.secret_ref)), {
        table: 'runner_pools',
        id: pool.id,
      });
    }

    await changed(deps, pool.id, { change: 'removed' });

    return { tokenScopes: slots.map(slot => slotScope(pool, slot)) };
  });

/**
 * Stores what the reconciler saw. Emits `runner.updated` only when the state
 * or the busy count changed, so polling does not flood the event log. A look
 * that began before somebody started the pool does not say that it is stopped.
 * Holds because of the row lock: removing the pool waits, or it is gone here.
 *
 * @param {RunnersDeps} deps - The store, transactor and clock
 * @param {Pick<RunnerPool, 'id' | 'desired'>} pool - The pool as the look found it
 * @param {PoolStatus} seen - The pool's status
 * @param {{ n: number, status: SlotStatus }[]} slots - Each slot's status
 * @returns {Promise<void>}
 */
const recordStatus = async (deps, { id: poolId, desired }, seen, slots) => {
  await deps.tx.run(async () => {
    const row = await poolRow(deps, poolId, forUpdate(deps.store));
    const before = fromJson(row.status, {});
    const status = believable(row, desired, seen);
    const now = deps.clock.now();

    await deps.store.run(
      'UPDATE runner_pools SET status = ?, observed_at = ? WHERE id = ?',
      [toJson(scrubRecord(status)), now, poolId]
    );

    for (const slot of slots) {
      await deps.store.run(
        'UPDATE runner_slots SET status = ?, observed_at = ? WHERE pool_id = ? AND n = ?',
        [toJson(scrubRecord(slot.status)), now, poolId, slot.n]
      );
    }

    if (before.state !== status.state || before.busy !== status.busy) {
      await changed(deps, poolId, {
        change: 'status',
        state: status.state,
        busy: status.busy ?? 0,
      });
    }
  });
};

/**
 * Remote runner pools, their slots and messages, and the hold on jobs that
 * follow a runner session's request.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {{ secrets: SecretsService, queue: QueueService,
 * approvals: ApprovalsService }} services - The services it builds on
 * @returns {BoundOperations<{ getPool: typeof getPool, listPools: typeof
 * listPools, listSlots: typeof listSlots, addPool: typeof addPool, updatePool:
 * typeof updatePool, setDesired: typeof setDesired, setSecret: typeof
 * setSecret, revealSecret: typeof revealSecret, removePool: typeof removePool,
 * recordStatus: typeof recordStatus, recordSlotStatus: typeof recordSlotStatus,
 * slotsInUse: typeof slotsInUse, setSlotToken: typeof setSlotToken,
 * sendMessage: typeof sendMessage, inbox: typeof inbox, pruneMessages: typeof
 * pruneMessages, exposure: typeof exposure, holdJob: typeof holdJob,
 * repairHeldJobs: typeof repairHeldJobs, settleHeldJobs: typeof
 * settleHeldJobs }>} The bound runner operations
 */
export const createRunnersService = (deps, services) =>
  bindOperations(
    {
      ...deps,
      secretsService: services.secrets,
      queue: services.queue,
      approvals: services.approvals,
    },
    {
      getPool,
      listPools,
      listSlots,
      addPool,
      updatePool,
      setDesired,
      setSecret,
      revealSecret,
      removePool,
      recordStatus,
      recordSlotStatus,
      slotsInUse,
      setSlotToken,
      sendMessage,
      inbox,
      pruneMessages,
      exposure,
      holdJob,
      repairHeldJobs,
      settleHeldJobs,
    }
  );
