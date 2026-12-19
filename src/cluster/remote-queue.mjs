import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { PROVIDER_IDS } from '#config/constants.mjs';

import { LEASE_HEARTBEAT_TIMEOUT_MS } from './constants.mjs';
import { createPrimaryClient } from './primary.mjs';

/** @import { GitGrant, GrantPurpose } from '#git/types.d.ts' */
/** @import { Job, NodeInfo } from '#services/types.d.ts' */
/**
 * @import {
 *   CompleteResult,
 *   Failure,
 *   JoinInfo,
 *   LeaseRequest,
 *   PrimaryClient,
 *   PrimaryClientOptions,
 *   PrimaryInfo,
 *   RemoteAgentAccess,
 *   RemoteLeasedJob,
 *   RemoteQueueClient,
 * } from './types.d.ts'
 */

/**
 * The body of a fenced call on a leased job.
 *
 * @param {string} jobId - The job
 * @param {string} leaseToken - The lease's fencing token
 * @param {object} [extra] - More fields for the call
 * @returns {Record<string, unknown>} The request body
 */
const leaseBody = (jobId, leaseToken, extra = {}) => ({
  jobId,
  leaseToken,
  ...extra,
});

/**
 * A recorder that sends one row to a cluster collection on the primary.
 *
 * @param {PrimaryClient} primary - The primary's client
 * @param {string} path - The collection path, e.g. `/cluster/usage`
 * @returns {{ record: (input: unknown) => Promise<string> }} The recorder
 */
const remoteRecorder = (primary, path) => ({
  /**
   * Records one row on the primary.
   *
   * @param {unknown} input - The row, validated by the primary
   * @returns {Promise<string>} The new row's id
   */
  async record(input) {
    const result = await primary.request('POST', path, { records: [input] });

    return result.ids[0];
  },
});

/**
 * The fenced calls on a leased job, which fail with E_CONFLICT once the
 * lease is lost.
 *
 * @param {PrimaryClient} primary - The primary's client
 * @returns
 * {Pick<RemoteQueueClient, 'heartbeat' | 'markRunning' | 'complete' | 'fail'>}
 * The calls
 */
const leaseCalls = primary => ({
  /**
   * Extends a lease on the primary, with the heartbeat's short timeout.
   *
   * @param {string} id - The job
   * @param {string} leaseToken - The lease's fencing token
   * @returns {Promise<{ leaseExpiresAt: number }>} The new lease expiry
   */
  heartbeat: (id, leaseToken) =>
    primary.request('POST', '/cluster/heartbeat', leaseBody(id, leaseToken), {
      timeoutMs: LEASE_HEARTBEAT_TIMEOUT_MS,
    }),

  /**
   * Marks a leased job as running.
   *
   * @param {string} id - The job
   * @param {string} leaseToken - The lease's fencing token
   * @param {{ pid?: number | null, branch?: string | null }} [info] - The
   * agent's pid and branch
   * @returns {Promise<Job>} The job
   */
  markRunning: (id, leaseToken, info = {}) =>
    primary.request(
      'POST',
      '/cluster/running',
      leaseBody(id, leaseToken, info)
    ),

  /**
   * Completes a leased job.
   *
   * @param {string} id - The job
   * @param {string} leaseToken - The lease's fencing token
   * @param {CompleteResult} [result] - The outcome
   * @returns {Promise<Job>} The job
   */
  complete: (id, leaseToken, result = {}) =>
    primary.request(
      'POST',
      '/cluster/complete',
      leaseBody(id, leaseToken, result)
    ),

  /**
   * Fails a leased job.
   *
   * @param {string} id - The job
   * @param {string} leaseToken - The lease's fencing token
   * @param {Failure} failure - The error and whether
   * to retry
   * @returns {Promise<Job>} The job
   */
  fail: (id, leaseToken, failure) =>
    primary.request(
      'POST',
      '/cluster/fail',
      leaseBody(id, leaseToken, failure)
    ),
});

/**
 * Calls the primary and keeps what its answer says the primary serves.
 *
 * @param {PrimaryClient} primary - The primary's client
 * @param {{ features: string[] | null }} seen - Where to keep it
 * @returns {(method: 'GET' | 'POST', path: string, body: unknown, pick: (result: any) => string[] | undefined) => Promise<any>}
 * The call
 */
const noteFeatures = (primary, seen) => async (method, path, body, pick) => {
  const result = await primary.request(method, path, body);

  seen.features = pick(result) ?? [];

  return result;
};

/**
 * Satellite side of the cluster API: the queue methods the executor uses,
 * with the same names and fencing semantics as the queue service (E_CONFLICT
 * when the lease is lost), carried to the primary's `/api/v1/cluster/*` over
 * the node's tunnel while it is up, else over HTTPS. The node id comes from the token binding on the
 * primary, never from the request.
 *
 * @param {PrimaryClientOptions} options - The primary URL, node token and
 * tunnel
 * @returns {RemoteQueueClient} The client
 */
export const createRemoteQueueClient = options => {
  const primary = createPrimaryClient(options);

  // A lease call whose response never arrived may still have leased a job:
  // its retry carries the same id.
  /** @type {string | null} */
  let pendingLease = null;
  // What the primary said it serves, from its last join, heartbeat or info.
  /** @type {{ features: string[] | null }} */
  const seen = { features: null };
  const call = noteFeatures(primary, seen);

  return {
    remote: true,
    baseUrl: primary.baseUrl,
    tunnel: options.tunnel ?? null,

    /**
     * Reads the primary's identity and this token's binding, and what it
     * serves.
     *
     * @returns {Promise<PrimaryInfo>} The primary's info
     */
    info: () =>
      call('GET', '/cluster/info', undefined, result => result?.features),

    /**
     * Registers (or re-registers) this node on the primary and binds the
     * token to its id.
     *
     * @param {JoinInfo} info - This node's identity and capacity
     * @returns {Promise<{ node: NodeInfo, primary: PrimaryInfo }>} The node
     * row and the primary's info
     */
    join: info =>
      call('POST', '/cluster/join', info, result => result?.primary?.features),

    /**
     * Node liveness for the primary's registry, with the latest host stats.
     *
     * @param {{ stats?: Record<string, unknown> }} [update] - The host stats
     * @returns {Promise<{ draining: boolean }>} Whether the node is draining
     */
    nodeHeartbeat: (update = {}) =>
      call('POST', '/cluster/node', update, result => result?.features),

    /**
     * Whether the primary serves a feature, from its last join, heartbeat or
     * info.
     *
     * @param {string} feature - A `PRIMARY_FEATURES` name
     * @returns {boolean | null} Null before the primary has answered
     */
    supports: feature =>
      seen.features === null ? null : seen.features.includes(feature),

    /**
     * Sends this node's updates report and takes back its pending update
     * request and whether to check now.
     *
     * @param {{ report: unknown, request: unknown }} body - The report and
     * the state of the request this node works on
     * @returns {Promise<{ request: any, check: boolean }>} What to do
     */
    syncUpdates: body => primary.request('POST', '/cluster/updates', body),

    /**
     * Leases the next job this node may run.
     *
     * @param {LeaseRequest} request - Capacity,
     * labels and projects; `nodeId` is ignored
     * @returns {Promise<RemoteLeasedJob | null>} The job with its project and
     * agent access, or null
     */
    async lease(request) {
      pendingLease ??= randomUUID();

      const result = await primary.request('POST', '/cluster/lease', {
        requestId: pendingLease,
        capacity: request.capacity ?? null,
        gpuCapacity: request.gpuCapacity ?? null,
        labels: request.labels,
        projects: request.projects,
        unavailable: request.unavailable,
        verifiedProviders: request.verifiedProviders,
        signedOut: request.signedOut,
        providerLimits: request.providerLimits,
      });

      pendingLease = null;

      if (!result?.job) {
        collectProbes(request, result?.verificationDue);
        return null;
      }

      return { ...result.job, project: result.project, agent: result.agent };
    },

    ...leaseCalls(primary),

    /**
     * This node's leased and running jobs with their lease tokens (executor
     * reattach after a restart).
     *
     * @returns {Promise<RemoteLeasedJob[]>} The jobs
     */
    async leasedBy() {
      const result = await primary.request('GET', '/cluster/leased');

      return result.jobs;
    },

    /**
     * The primary's git grant for a job this node holds: identity, signing
     * descriptor and credentials from its accounts and profiles.
     *
     * @param {string} id - The job
     * @param {string} leaseToken - The lease's fencing token
     * @param {GrantPurpose} purpose - Cloning for the job, or pushing
     * @returns {Promise<GitGrant>} The grant
     */
    gitGrant: (id, leaseToken, purpose) =>
      primary.request(
        'POST',
        '/cluster/git/grant',
        leaseBody(id, leaseToken, { purpose })
      ),

    /**
     * Asks the primary to revoke the tokens it minted for a job.
     *
     * @param {string} id - The job
     * @param {string} leaseToken - The lease's fencing token
     * @returns {Promise<{ revoked: number }>} How many were revoked
     */
    gitRelease: (id, leaseToken) =>
      primary.request(
        'POST',
        '/cluster/git/release',
        leaseBody(id, leaseToken)
      ),

    usage: remoteRecorder(primary, '/cluster/usage'),
    samples: remoteRecorder(primary, '/cluster/samples'),
  };
};

/**
 * @param {LeaseRequest} request - Local provider availability
 * @param {unknown} value - Providers with waiting jobs on the primary
 */
const collectProbes = (request, value) => {
  const due = z
    .array(z.enum(PROVIDER_IDS))
    .max(PROVIDER_IDS.length)
    .safeParse(value);
  for (const id of due.data ?? []) {
    if (request.unavailable?.[id] === 'is unverified') {
      request.verificationDue?.(id, null);
    }
  }
};
