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
  if (current?.attempt === attempt) {
    return;
  }
  if (current?.attempt) {
    // A replacement may start before the old wrapper's final is acknowledged.
    const retired = await getValue(deps, namespace, `${key}:${attempt}`);
    if (retired) {
      throw conflict(`job ${row.id} already replaced this usage attempt`);
    }
    await setValue(deps, {
      namespace,
      key: `${key}:${current.attempt}`,
      value: current,
    });
  }
  await setValue(deps, { namespace, key, value: { attempt } });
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
 * A replacement wrapper takes over live reporting but cannot revoke or
 * reset its predecessor's final receipt.
 * @param {ServiceDeps} deps - Services with the job locked
 * @param {string} lease - Node and lease verifier
 * @param {string} attempt - Wrapper id
 */
const receiptFor = async (deps, lease, attempt) => {
  const current = await getValue(deps, namespace, lease);
  if (!current?.attempt || current.attempt === attempt) {
    return { key: lease, receipt: current ?? {}, replaced: false };
  }
  const key = `${lease}:${attempt}`;
  const previous = await getValue(deps, namespace, key);
  return { key, receipt: previous ?? {}, replaced: true };
};

/**
 * Serialize satellite writes with settlement and acknowledge an identical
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
  const lease = keyOf(jobId, nodeId, leaseToken);
  const { key, receipt, replaced } = await receiptFor(deps, lease, attempt);
  const digest = final ? hash('sha256', JSON.stringify(data)) : null;
  if (digest && receipt.digest === digest) {
    return false;
  }
  const held =
    !replaced && row.lease_node === nodeId && row.lease_token === leaseToken;
  // Only a registered wrapper (or a lease cancelled before registration)
  // can reconcile its own rows after losing the right to publish live usage.
  const delayed = final && (receipt.attempt === attempt || receipt.cancelled);
  if (receipt.digest || (!held && !delayed)) {
    throw conflict(`job ${jobId} has no matching usage lease`);
  }
  if (!receipt.attempt || final) {
    await setValue(deps, {
      namespace,
      key,
      value: { attempt, digest },
    });
  }
  return true;
};
