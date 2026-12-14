import { randomUUID } from "node:crypto";

import { createPrimaryClient } from "./primary.js";

/** @import { Job, LeasedJob } from '../services/job-model.js' */
/** @import { Project } from '../services/projects.js' */
/** @import { NodeInfo } from '../services/nodes.js' */
/** @import { PrimaryClientOptions } from './primary.js' */

/**
 * Under the executor's heartbeat period (15 s): a renewal that hangs gives way to the next one instead of holding up
 * every renewal until the lease fence stops the node's jobs.
 */
const HEARTBEAT_TIMEOUT_MS = 10_000;

/**
 * Credentials the primary mints for a job leased by a satellite: the worker's MCP calls must reach the primary (where
 * requests, approvals and progress live), not the satellite's own local store.
 * @typedef {object} RemoteAgentAccess
 * @property {string} token        `agent` role token scoped to `job:<id>`, revoked when the job finishes
 * @property {string} mcpUrl
 * @property {number | null} expiresAt
 */

/** @typedef {LeasedJob & { project: Project, agent: RemoteAgentAccess }} RemoteLeasedJob */

/**
 * @typedef {object} JoinInfo
 * @property {string} nodeId
 * @property {string} name
 * @property {string[]} [labels]
 * @property {number | null} [capacity]
 * @property {string} version
 * @property {string | null} [address]
 */

/**
 * @typedef {object} PrimaryInfo
 * @property {string} instance
 * @property {string} version
 * @property {string} nodeId
 * @property {string} mode
 * @property {boolean} leader
 * @property {string | null} boundNode   node id this token is bound to, if it has joined before
 */

/**
 * @param {string} id
 * @param {string} leaseToken
 * @param {Record<string, unknown>} [extra]
 */
const leaseBody = (id, leaseToken, extra = {}) => ({ jobId: id, leaseToken, ...extra });

/**
 * Satellite side of the cluster API: the queue methods the executor uses, with the same names and fencing semantics
 * as the queue service (E_CONFLICT when the lease is lost), carried over HTTPS to the primary's `/api/v1/cluster/*`.
 * The node id comes from the token binding on the primary, never from the request.
 * @param {PrimaryClientOptions} options
 */
export function createRemoteQueueClient(options) {
  const primary = createPrimaryClient(options);
  // A lease call whose response never arrived may still have leased a job: its retry carries the same id.
  /** @type {string | null} */
  let pendingLease = null;

  return {
    remote: true,
    baseUrl: primary.baseUrl,

    /** @returns {Promise<PrimaryInfo>} */
    info() {
      return primary.request("GET", "/cluster/info");
    },

    /**
     * Registers (or re-registers) this node on the primary and binds the token to its id.
     * @param {JoinInfo} info
     * @returns {Promise<{ node: NodeInfo, primary: PrimaryInfo }>}
     */
    join(info) {
      return primary.request("POST", "/cluster/join", info);
    },

    /**
     * Node liveness for the primary's registry, with the latest host stats.
     * @param {{ stats?: Record<string, unknown> }} [update]
     * @returns {Promise<{ draining: boolean }>}
     */
    nodeHeartbeat(update = {}) {
      return primary.request("POST", "/cluster/node", update);
    },

    /**
     * @param {{ nodeId?: string, capacity?: number | null, labels?: string[], projects?: string[] }} request
     *   `nodeId` is ignored: the primary uses the node the token is bound to
     * @returns {Promise<RemoteLeasedJob | null>}
     */
    async lease(request) {
      pendingLease ??= randomUUID();
      const result = await primary.request("POST", "/cluster/lease", {
        requestId: pendingLease,
        capacity: request.capacity ?? null,
        labels: request.labels,
        projects: request.projects,
      });
      pendingLease = null;
      if (!result?.job) return null;
      return { ...result.job, project: result.project, agent: result.agent };
    },

    /**
     * @param {string} id
     * @param {string} leaseToken
     * @returns {Promise<{ leaseExpiresAt: number }>}
     */
    heartbeat(id, leaseToken) {
      return primary.request("POST", "/cluster/heartbeat", leaseBody(id, leaseToken), {
        timeoutMs: HEARTBEAT_TIMEOUT_MS,
      });
    },

    /**
     * @param {string} id
     * @param {string} leaseToken
     * @param {{ pid?: number | null, branch?: string | null }} [info]
     * @returns {Promise<Job>}
     */
    markRunning(id, leaseToken, info = {}) {
      return primary.request("POST", "/cluster/running", leaseBody(id, leaseToken, info));
    },

    /**
     * @param {string} id
     * @param {string} leaseToken
     * @param {{ exitCode?: number | null, resultSummary?: string | null, resultText?: string | null,
     *   metadata?: Record<string, unknown> }} [result]
     * @returns {Promise<Job>}
     */
    complete(id, leaseToken, result = {}) {
      return primary.request("POST", "/cluster/complete", leaseBody(id, leaseToken, result));
    },

    /**
     * @param {string} id
     * @param {string} leaseToken
     * @param {{ error: string, retryable?: boolean, exitCode?: number | null }} failure
     * @returns {Promise<Job>}
     */
    fail(id, leaseToken, failure) {
      return primary.request("POST", "/cluster/fail", leaseBody(id, leaseToken, failure));
    },

    /**
     * This node's leased/running jobs with their lease tokens (executor reattach after a restart).
     * @param {string} [_nodeId]  ignored, see `lease`
     * @returns {Promise<RemoteLeasedJob[]>}
     */
    async leasedBy(_nodeId) {
      const result = await primary.request("GET", "/cluster/leased");
      return result.jobs;
    },

    usage: {
      /**
       * @param {import('zod').input<typeof import('../services/usage.js').usageSchema>} input
       * @returns {Promise<string>}
       */
      async record(input) {
        const result = await primary.request("POST", "/cluster/usage", { records: [input] });
        return result.ids[0];
      },
    },

    samples: {
      /**
       * @param {import('zod').input<typeof import('../services/samples.js').sampleSchema>} input
       * @returns {Promise<string>}
       */
      async record(input) {
        const result = await primary.request("POST", "/cluster/samples", { records: [input] });
        return result.ids[0];
      },
    },
  };
}

/** @typedef {ReturnType<typeof createRemoteQueueClient>} RemoteQueueClient */
