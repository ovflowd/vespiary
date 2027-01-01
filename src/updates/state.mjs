import { KV_NAMESPACE } from './constants.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { Behind } from './rollout/plan.mjs' */
/**
 * @import {
 *   ApplyResult,
 *   LatestCache,
 *   NodeReport,
 *   UpdateRequest,
 * } from './types.d.ts'
 */

/**
 * Tells open pages to read the updates again, unless nothing changed: a
 * satellite repeats its report and its request with every sync. In the
 * transaction of the write, so a write that was made never counts as failed.
 *
 * @param {Services} services - The service layer
 * @param {unknown} before - What was stored
 * @param {unknown} after - What is stored now
 * @returns {Promise<void>}
 */
const signal = async (services, before, after) => {
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    await services.eventsLog.changed('updates');
  }
};

/**
 * A node's last report.
 *
 * @param {Services} services - The service layer
 * @param {string} nodeId - The node
 * @returns {Promise<NodeReport | null>} The report, or null before the first
 */
export const getReport = async (services, nodeId) => {
  const report = await services.kv.get(KV_NAMESPACE, `report:${nodeId}`);

  return report ?? null;
};

/**
 * Saves a node's report. Without an outcome it keeps the stored one, whose row
 * is locked: an update can end while a scan runs.
 *
 * @param {Services} services - The service layer
 * @param {Omit<NodeReport, 'last'> & Partial<NodeReport>} scanned - The report
 * @returns {Promise<NodeReport>} The report as stored
 */
export const saveReport = (services, scanned) =>
  services.kv.transaction(async () => {
    const key = `report:${scanned.nodeId}`;
    const previous = await services.kv.get(KV_NAMESPACE, key, { lock: true });
    const report = { ...scanned, last: scanned.last ?? previous?.last ?? null };
    await services.kv.set(KV_NAMESPACE, key, report);
    await signal(services, previous ?? null, report);

    return report;
  });

/**
 * A node's pending update request.
 *
 * @param {Services} services - The service layer
 * @param {string} nodeId - The node
 * @returns {Promise<UpdateRequest | null>} The request, or null
 */
export const getRequest = async (services, nodeId) => {
  const request = await services.kv.get(KV_NAMESPACE, `request:${nodeId}`);

  return request ?? null;
};

/**
 * Saves a node's update request.
 *
 * @param {Services} services - The service layer
 * @param {UpdateRequest} request - The request
 * @returns {Promise<void>}
 */
export const saveRequest = (services, request) =>
  services.kv.transaction(async () => {
    await services.kv.set(KV_NAMESPACE, `request:${request.nodeId}`, request);
    await services.eventsLog.changed('updates');
  });

/**
 * Saves a new update request unless the node already has one, so two
 * processes sharing the store never both queue one.
 *
 * @param {Services} services - The service layer
 * @param {UpdateRequest} request - The request
 * @returns {Promise<boolean>} Whether it was saved
 */
export const addRequest = (services, request) =>
  services.kv.compareAndSet(
    KV_NAMESPACE,
    `request:${request.nodeId}`,
    undefined,
    request
  );

/**
 * Replaces (or, with no next state, drops) a node's request only while it is
 * still stored as the caller read it: another process sharing the store may
 * have moved, closed or dropped it meanwhile, and a blind write would bring
 * it back.
 *
 * @param {Services} services - The service layer
 * @param {UpdateRequest} previous - The request as read
 * @param {UpdateRequest | undefined} next - Its new state, or undefined to
 * drop it
 * @returns {Promise<boolean>} Whether it was written
 */
export const replaceRequest = (services, previous, next) =>
  services.kv.transaction(async () => {
    const written = await services.kv.compareAndSet(
      KV_NAMESPACE,
      `request:${previous.nodeId}`,
      previous,
      next
    );

    if (written) {
      await signal(services, previous, next);
    }

    return written;
  });

/**
 * Drops a node's update request.
 *
 * @param {Services} services - The service layer
 * @param {string} nodeId - The node
 * @returns {Promise<void>}
 */
export const deleteRequest = (services, nodeId) =>
  services.kv.transaction(async () => {
    await services.kv.delete(KV_NAMESPACE, `request:${nodeId}`);
    await services.eventsLog.changed('updates');
  });

/**
 * Marks a node's request as cancelled by the owner, for the process that
 * runs it to act on. Kept apart from the request, which that process
 * rewrites as it moves on, so neither write loses the other.
 *
 * @param {Services} services - The service layer
 * @param {UpdateRequest} request - The request
 * @param {string} by - Who cancelled it
 * @returns {Promise<void>}
 */
export const markCancel = async (services, request, by) => {
  await services.kv.set(KV_NAMESPACE, `cancel:${request.nodeId}`, {
    requestId: request.id,
    by,
  });
};

/**
 * Who cancelled a node's request, when the owner did.
 *
 * @param {Services} services - The service layer
 * @param {UpdateRequest} request - The request
 * @returns {Promise<string | null>} Who cancelled it, or null
 */
export const cancelledBy = async (services, request) => {
  const mark = await services.kv.get(KV_NAMESPACE, `cancel:${request.nodeId}`);

  return mark?.requestId === request.id ? mark.by : null;
};

/**
 * Drops a node's request and its cancel mark.
 *
 * @param {Services} services - The service layer
 * @param {string} nodeId - The node
 * @returns {Promise<void>}
 */
export const dropRequest = async (services, nodeId) => {
  await deleteRequest(services, nodeId);
  await services.kv.delete(KV_NAMESPACE, `cancel:${nodeId}`);
};

/**
 * This node's cache of latest versions.
 *
 * @param {Services} services - The service layer
 * @param {string} nodeId - The node
 * @returns {Promise<LatestCache>} The cache, empty at first
 */
export const getLatestCache = async (services, nodeId) => {
  const cache = await services.kv.get(KV_NAMESPACE, `latest:${nodeId}`);

  return cache ?? {};
};

/**
 * Saves this node's cache of latest versions.
 *
 * @param {Services} services - The service layer
 * @param {string} nodeId - The node
 * @param {LatestCache} cache - The cache
 * @returns {Promise<void>}
 */
export const saveLatestCache = async (services, nodeId, cache) => {
  await services.kv.set(KV_NAMESPACE, `latest:${nodeId}`, cache);
};

/**
 * Asks a node to check for updates on its next round.
 *
 * @param {Services} services - The service layer
 * @param {string} nodeId - The node
 * @param {number} at - When it was asked
 * @returns {Promise<void>}
 */
export const askCheck = async (services, nodeId, at) => {
  await services.kv.set(KV_NAMESPACE, `check:${nodeId}`, at);
};

/**
 * Takes a node's pending check request, if any.
 *
 * @param {Services} services - The service layer
 * @param {string} nodeId - The node
 * @returns {Promise<boolean>} Whether a check was asked for
 */
export const takeCheck = async (services, nodeId) => {
  const asked = await services.kv.delete(KV_NAMESPACE, `check:${nodeId}`);

  return asked;
};

/**
 * Audits an outcome a node reported for a request that was no longer
 * pending (closed meanwhile, or forgotten), so no install goes unrecorded.
 *
 * @param {Services} services - The service layer
 * @param {string} nodeId - The node
 * @param {ApplyResult} result - The outcome
 * @returns {Promise<void>}
 */
export const auditLateResult = async (services, nodeId, result) => {
  await services.audit.record({
    actor: 'updates',
    via: 'updates',
    action: 'updates.applied',
    target: `${nodeId}:${result.target}`,
    data: {
      ok: result.ok,
      from: result.from,
      to: result.to,
      error: result.error,
      requestId: result.requestId,
      late: true,
    },
  });
};

/**
 * Closes a request once its node reported the outcome: drops it, takes the
 * node back into service when the request drained it, and audits the result
 * under the person who asked. A request another process closed or dropped
 * meanwhile is left alone, so it is not undrained or audited twice; an
 * outcome for it is still audited, as late.
 *
 * The undrain does not ask who drained the node last: while a request is
 * pending, the owner cannot undrain the node (the undrain route refuses), so
 * a drain asked for in that time was already in place and the update's own.
 *
 * @param {Services} services - The service layer of the store that holds the
 * request (the primary's for a satellite)
 * @param {UpdateRequest} request - The request as stored
 * @param {ApplyResult | null} result - The outcome, null when cancelled
 * @param {{ actor: string, reason?: string } & Behind} [by] - Who cancelled it,
 * and why where Vespiary did
 * @returns {Promise<boolean>} Whether this call closed it
 */
export const closeRequest = async (services, request, result, by) => {
  return services.kv.transaction(async () => {
    const dropped = await replaceRequest(services, request, undefined);

    if (!dropped) {
      if (result) {
        await auditLateResult(services, request.nodeId, result);
      }

      return false;
    }

    await services.kv.delete(KV_NAMESPACE, `cancel:${request.nodeId}`);

    if (request.drained) {
      await services.nodes.setDraining(request.nodeId, false, {
        by: 'updates',
      });
    }

    const { reason, ...who } = by ?? {};
    await services.audit.record({
      actor: request.requestedBy,
      ...who,
      via: 'updates',
      action: result ? 'updates.applied' : 'updates.cancel',
      target: `${request.nodeId}:${request.target}`,
      data: result
        ? {
            ok: result.ok,
            from: result.from,
            to: result.to,
            error: result.error,
          }
        : { version: request.version, ...(reason && { reason }) },
    });

    return true;
  });
};

/** Per node, the last read-then-write of its request: it settles when done. */
const nodeLocks = new Map();

/**
 * Runs a read-then-write of a node's request after every earlier one on that
 * node finished, so two applies, or a cancel and the runner, never both act
 * on the state they read before the other wrote.
 *
 * @template T
 * @param {string} nodeId - The node
 * @param {() => Promise<T>} work - The read and write
 * @returns {Promise<T>} What the work returned
 */
export const withNodeLock = async (nodeId, work) => {
  const previous = nodeLocks.get(nodeId);
  /** @type {PromiseWithResolvers<void>} */
  const { promise: done, resolve } = Promise.withResolvers();

  // Taken before the first await, so callers queue in the order they came.
  nodeLocks.set(nodeId, done);

  try {
    await previous;

    const result = await work();

    return result;
  } finally {
    resolve();

    if (nodeLocks.get(nodeId) === done) {
      nodeLocks.delete(nodeId);
    }
  }
};

/**
 * Forgets a node that left the cluster: its report, request, cancel mark,
 * caches, check and the advisories its last alert named.
 * A request still pending is audited as cancelled; there is no node left to
 * undrain.
 *
 * @param {Services} services - The service layer
 * @param {string} nodeId - The node
 * @returns {Promise<void>}
 */
export const forgetNode = async (services, nodeId) => {
  let pending = await getRequest(services, nodeId);
  let dropped = false;

  // Every member re-emits node.left and forgets the node: only the one whose
  // drop lands audits the cancel, and a request moved meanwhile is read again.
  while (pending && !dropped) {
    dropped = await replaceRequest(services, pending, undefined);

    if (!dropped) {
      pending = await getRequest(services, nodeId);
    }
  }

  for (const key of [
    'report',
    'channel',
    'cancel',
    'latest',
    'check',
    'advisories',
    'advisory-alert',
  ]) {
    await services.kv.delete(KV_NAMESPACE, `${key}:${nodeId}`);
  }

  if (pending && dropped) {
    await services.audit.record({
      actor: 'updates',
      via: 'updates',
      action: 'updates.cancel',
      target: `${nodeId}:${pending.target}`,
      data: { version: pending.version, reason: 'node removed' },
    });
  }
};
