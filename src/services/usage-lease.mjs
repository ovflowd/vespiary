import { hash } from 'node:crypto';

import { conflict } from '#core/errors.mjs';

import { getValue, setValue } from './kv.mjs';
import { lockJob } from './queue/rows.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { ServiceDeps } from './types.d.ts' */

const namespace = 'usage-leases';

/**
 * Keep the verifier private, independent of the job's next lease.
 * @param {string} jobId - Job
 * @param {string} nodeId - Authenticated node
 * @param {string} token - Lease token
 * @returns {string} Receipt key
 */
const keyOf = (jobId, nodeId, token) =>
  hash('sha256', JSON.stringify([jobId, nodeId, token]));

/**
 * Bind a launch before its first live reading. A hook refresh can start
 * another wrapper under the same lease.
 * @param {ServiceDeps} deps - Services
 * @param {Row} row - Locked job
 * @param {string} [attempt] - Satellite wrapper id
 */
export const startUsage = async (deps, row, attempt) => {
  if (!attempt) {
    return;
  }
  const key = keyOf(row.id, row.lease_node, row.lease_token);
  const current = await getValue(deps, namespace, key);
  if (current?.attempt !== attempt) {
    await setValue(deps, { namespace, key, value: { attempt } });
  }
};

/**
 * Only final usage can outlive a cancellation. Save the verification key
 * in the transaction that invalidates the lease, even with no live usage.
 * @param {ServiceDeps} deps - Services
 * @param {Row} row - Locked job
 */
export const cancelUsage = async (deps, row) => {
  if (!row.lease_token) {
    return;
  }
  const key = keyOf(row.id, row.lease_node, row.lease_token);
  const current = await getValue(deps, namespace, key);
  await setValue(deps, {
    namespace,
    key,
    value: { ...current, cancelled: true },
  });
};

/**
 * Serialize satellite writes with cancellation and acknowledge an identical
 * final replay without moving its timestamp or accepting a later revision.
 * @param {ServiceDeps} deps - Services inside the snapshot transaction
 * @param {{jobId: string, nodeId: string, snapshot: {leaseToken?: string, attempt: string, final?: boolean}}} data - Node-stamped report
 * @returns {Promise<boolean>} Whether this report needs writing
 */
export const acceptUsage = async (deps, data) => {
  const { jobId, nodeId, snapshot } = data;
  const { attempt, leaseToken, final } = snapshot;
  if (!leaseToken) {
    return true;
  }
  const row = await lockJob(deps, jobId);
  const key = keyOf(jobId, nodeId, leaseToken);
  const saved = await getValue(deps, namespace, key);
  const current = saved ?? {};
  const digest = final ? hash('sha256', JSON.stringify(data)) : null;
  if (digest && current.digest === digest) {
    return false;
  }
  const held = row.lease_node === nodeId && row.lease_token === leaseToken;
  if (
    (!held && !(final && current.cancelled)) ||
    (current.attempt && current.attempt !== attempt) ||
    current.digest
  ) {
    throw conflict(`job ${jobId} has no matching usage lease`);
  }
  if (!current.attempt || final) {
    await setValue(deps, {
      namespace,
      key,
      value: { ...current, attempt, digest },
    });
  }
  return true;
};
