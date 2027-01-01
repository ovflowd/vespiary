/** @import {output} from 'zod' */
/** @import {launchLimits} from '#executor/controls.mjs' */
import { randomUUID } from 'node:crypto';

import { BODY_LIMIT } from '#api/constants.mjs';
import { unavailable } from '#core/errors.mjs';
import { withoutReports, withoutSeen } from '#executor/check-report.mjs';

import {
  ACCOUNT_USE_FEATURE,
  ACCOUNT_LABEL_FEATURE,
  FAILURE_KIND_FEATURE,
  CHECK_RUNS_FEATURE,
  COPY_TIMEOUT_MS,
  GATE_FAILURE_SUMMARY_FEATURE,
  JOB_WAITS_FEATURE,
  SEEN_TESTS_FEATURE,
  RECORD_BATCHES_FEATURE,
  RECORD_TIMEOUT_MS,
  LEASE_HEARTBEAT_TIMEOUT_MS,
  LEASE_PROTOCOL,
  ROLLOUT_FEATURE,
  MEMORY_POOL_FEATURE,
  CPU_FEATURE,
  AGENT_TRAILER_FEATURE,
  HELD_PROJECTS_FEATURE,
  PRIMARY_RULES_FEATURE,
  TERMS_FEATURE,
  USAGE_SETTLEMENT_FEATURE,
} from './constants.mjs';
import { termsOffer, recordHeldTerms } from './lease-terms.mjs';
import { addedChecks, withOwnRules } from './primary-rules.mjs';
import { createPrimaryClient } from './primary.mjs';
import { createRecordBatch } from './record-batch.mjs';

/** @import { CheckRun } from '#executor/check-report.mjs' */
/** @import { RecordMessage } from './record-types.d.ts' */
/** @import { GitGrant, GrantPurpose } from '#git/types.d.ts' */
/** @import { Job, JobResult, NodeInfo } from '#services/types.d.ts' */
/**
 * @import {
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

/** @param {Record<string, unknown>} body - A request to the primary
 * @param {(runs: CheckRun[]) => CheckRun[]} change - What to do with its check runs
 * @returns {Record<string, unknown>} The request with the others */
const withRuns = (body, change) => {
  const { checkRuns, metadata } =
    /** @type {{ checkRuns?: CheckRun[], metadata?: { checkRuns?: CheckRun[] } }} */ (
      body
    );
  return {
    ...body,
    ...(checkRuns && { checkRuns: change(checkRuns) }),
    ...(metadata?.checkRuns && {
      metadata: { ...metadata, checkRuns: change(metadata.checkRuns) },
    }),
  };
};

/** @param {Record<string, unknown>} body - A request to the primary
 * @returns {boolean} Whether the primary takes one of its size */
const fits = body => Buffer.byteLength(JSON.stringify(body)) <= BODY_LIMIT;

/** @param {Record<string, unknown>} body - A request to the primary
 * @returns {Record<string, unknown>} The request, without test reports when the
 * primary would refuse it for its size, and before that without what was only
 * seen of tests */
const fitted = body => {
  if (fits(body)) {
    return body;
  }
  const unseen = withRuns(body, withoutSeen);
  return fits(unseen) ? unseen : withRuns(unseen, withoutReports);
};

/** An older primary would store what was only seen, and show it to agents.
 * @template {object} T
 * @param {T} result - How a job ended
 * @param {(feature: string) => boolean} serves - Whether the primary accepts
 * what a feature adds
 * @returns {T} What the primary may get of it */
const forPeople = (result, serves) =>
  serves(SEEN_TESTS_FEATURE)
    ? result
    : /** @type {T} */ (
        withRuns(/** @type {Record<string, unknown>} */ (result), withoutSeen)
      );

/**
 * The body of a fenced call on a leased job.
 *
 * @param {string} jobId - The job
 * @param {string} leaseToken - The lease's fencing token
 * @param {object} [extra] - More fields for the call
 * @returns {Record<string, unknown>} The request body
 */
const leaseBody = (jobId, leaseToken, extra = {}) =>
  fitted({ jobId, leaseToken, ...extra });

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

    const id = result?.ids?.[0];
    if (typeof id !== 'string' || !id) {
      throw unavailable(`primary did not acknowledge ${path}`);
    }
    return id;
  },
});

/**
 * What the node records on the primary: together in batches, which an older
 * primary does not take.
 *
 * @param {PrimaryClient} primary - The primary's client
 * @param {(feature: string) => boolean} serves - Whether the primary accepts
 * what a feature adds
 * @returns {Pick<RemoteQueueClient, 'records' | 'usage' | 'samples'>} The
 * recorders
 */
const recorders = (primary, serves) => {
  /** @param {RecordMessage} message - The batch
   * @returns {Promise<unknown>} The primary's answer */
  const send = message =>
    primary.request('POST', '/cluster/records', message, {
      timeoutMs: RECORD_TIMEOUT_MS,
    });
  /** @returns {boolean} Whether the primary takes batches */
  const supported = () => serves(RECORD_BATCHES_FEATURE);
  const records = createRecordBatch({
    send,
    direct: {
      usage: remoteRecorder(primary, '/cluster/usage').record,
      samples: remoteRecorder(primary, '/cluster/samples').record,
    },
    supported,
  });

  return { records, usage: records.usage, samples: records.samples };
};

/**
 * The fenced calls on a leased job, which fail with E_CONFLICT once the
 * lease is lost.
 *
 * @param {PrimaryClient} primary - The primary's client
 * @param {(feature: string) => boolean} serves - Whether the primary accepts
 * what a feature adds
 * @returns
 * {Pick<RemoteQueueClient, 'heartbeat' | 'waits' | 'markRunning' | 'complete' | 'fail'>}
 * The calls
 */
const leaseCalls = (primary, serves) => ({
  /**
   * Extends a lease on the primary, with the heartbeat's short timeout.
   *
   * @param {string} id - The job
   * @param {string} leaseToken - The lease's fencing token
   * @returns {Promise<{ leaseExpiresAt: number, leaseTtlMs?: number }>} The new lease expiry
   */
  heartbeat: (id, leaseToken) =>
    primary.request('POST', '/cluster/heartbeat', leaseBody(id, leaseToken), {
      timeoutMs: LEASE_HEARTBEAT_TIMEOUT_MS,
    }),

  /**
   * What the job waits for on the primary. An older primary has no such
   * route, so its answer is not known.
   *
   * @param {string} id - The job
   * @param {string} leaseToken - The lease's fencing token
   * @returns {Promise<{ subJobs: number, approvals: number } | null>} The open
   * sub-jobs and approvals, or null when the primary cannot say
   */
  waits: async (id, leaseToken) => {
    if (!serves(JOB_WAITS_FEATURE)) {
      return null;
    }

    const body = leaseBody(id, leaseToken);
    return primary.request('POST', '/cluster/waits', body, {
      timeoutMs: LEASE_HEARTBEAT_TIMEOUT_MS,
    });
  },

  /**
   * Marks a leased job as running.
   *
   * @param {string} id - The job
   * @param {string} leaseToken - The lease's fencing token
   * @param {{ usedAccountId?: string | null, usedAccountLabel?: string | null, limits?: output<typeof launchLimits>, attempt?: string, pid?: number | null, branch?: string | null }} [info] - The
   * agent's pid and branch
   * @returns {Promise<Job>} The job
   */
  markRunning: (
    id,
    leaseToken,
    { usedAccountId, usedAccountLabel, limits, ...info } = {}
  ) =>
    primary.request(
      'POST',
      '/cluster/running',
      leaseBody(id, leaseToken, {
        ...info,
        limits: serves(CPU_FEATURE) || !limits ? limits : legacyLimits(limits),
        ...(serves(ACCOUNT_USE_FEATURE) && { usedAccountId }),
        ...(serves(ACCOUNT_LABEL_FEATURE) && { usedAccountLabel }),
      })
    ),

  /**
   * Completes a leased job.
   *
   * @param {string} id - The job
   * @param {string} leaseToken - The lease's fencing token
   * @param {JobResult} [result] - The outcome
   * @returns {Promise<Job>} The job
   */
  complete: (id, leaseToken, { attempt, ...result } = {}) =>
    primary.request(
      'POST',
      '/cluster/complete',
      leaseBody(id, leaseToken, {
        ...forPeople(result, serves),
        memory: serves(MEMORY_POOL_FEATURE) ? result.memory : undefined,
        ...(serves(USAGE_SETTLEMENT_FEATURE) && { attempt }),
      })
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
  fail: (id, leaseToken, { attempt, ...failure }) =>
    primary.request(
      'POST',
      '/cluster/fail',
      leaseBody(id, leaseToken, {
        ...failure,
        checkRuns: serves(CHECK_RUNS_FEATURE)
          ? forPeople(failure, serves).checkRuns
          : undefined,
        gateFailureSummary: serves(GATE_FAILURE_SUMMARY_FEATURE)
          ? failure.gateFailureSummary
          : undefined,
        kind: serves(FAILURE_KIND_FEATURE) ? failure.kind : undefined,
        memory: serves(MEMORY_POOL_FEATURE) ? failure.memory : undefined,
        ...(serves(USAGE_SETTLEMENT_FEATURE) && { attempt }),
      })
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
 * @param {LeaseRequest} request - Which projects the node asks for
 * @param {string[] | null} features - What the primary serves; an older one
 * refuses a lease that names held projects, or says that this node fills in
 * `{agent}`
 * @returns {Pick<LeaseRequest, 'projects' | 'heldProjects'> & {
 * agentTrailer?: true }} What it is told
 */
const projectsOffer = ({ projects, heldProjects }, features) => ({
  projects,
  agentTrailer: features?.includes(AGENT_TRAILER_FEATURE) || undefined,
  heldProjects:
    features?.includes(HELD_PROJECTS_FEATURE) && heldProjects?.length
      ? heldProjects
      : undefined,
});

/**
 * A leased job's agent access, at the address this node joined through. Only
 * that one is known to work from here: the public URL the primary names may
 * not, for example behind NAT.
 *
 * @param {string} baseUrl - The address this node reaches the primary at
 * @param {RemoteAgentAccess | undefined} agent - The access in the lease
 * @returns {RemoteAgentAccess | undefined} The access, if the lease has any
 */
const reachableAccess = (baseUrl, agent) =>
  agent && { ...agent, mcpUrl: `${baseUrl}/mcp` };

/**
 * Whether a node must not lease yet: it does not have the current rules of a
 * primary that sends them. An older primary sends none to wait for.
 *
 * @param {LeaseRequest['rules']} rules - The node's rules
 * @param {string[] | null} features - What the primary serves
 * @returns {boolean} True while it waits
 */
const awaitsRules = (rules, features) =>
  rules?.current() === false &&
  features?.includes(PRIMARY_RULES_FEATURE) === true;

/**
 * The job in a lease's answer, as this node runs it. Without one, says how
 * much memory the next job waits for or that it waits for CPU cores, if the
 * primary knows.
 *
 * @param {any} result - The answer
 * @param {string} baseUrl - The address this node reaches the primary at
 * @param {LeaseRequest} request - What this node asked with
 * @returns {RemoteLeasedJob | null} The job with its project and agent
 * access, or null
 */
const leasedJob = (result, baseUrl, request) => {
  if (!result?.job) {
    if (result?.memoryBlocked) {
      request.memoryBlocked?.(result.memoryBlocked);
    }
    if (result?.cpuBlocked) {
      request.cpuBlocked?.();
    }

    return null;
  }

  const ownChecks = addedChecks(result, request.rules);

  return {
    ...result.job,
    firstFixModel: result.firstFixModel,
    ...(result.acp === true && { acp: true }),
    ...(ownChecks && { ownChecks }),
    project: withOwnRules(result, request.rules),
    agent: reachableAccess(baseUrl, result.agent),
  };
};

/**
 * Puts the rules that came with a leased job in force before it starts. If
 * they do not apply here, the job goes back to the queue.
 *
 * @param {any} result - The lease's answer
 * @param {LeaseRequest['rules']} rules - The node's rules
 * @param {RemoteQueueClient['fail']} fail - Fails a leased job
 * @returns {Promise<boolean>} Whether the job may start
 */
const takesRules = async (result, rules, fail) => {
  if (!result?.job || !rules) {
    return true;
  }

  const problem = await rules.follow(result.rules);

  if (problem !== null) {
    await fail(result.job.id, result.job.leaseToken, {
      error: `The node cannot apply the primary's rules. ${problem}`,
      retryable: true,
    });
  }

  return problem === null;
};

/**
 * Leases work and discovers features even before the background join.
 *
 * @param {string} baseUrl - The address this node reaches the primary at
 * @param {ReturnType<typeof noteFeatures>} call - The primary request
 * @param {{ features: string[] | null }} seen - The last advertised features
 * @param {{ memorySupported: () => boolean, fail: RemoteQueueClient['fail'] }} more
 * - Whether the primary accepts memory offers, and how to fail a leased job
 * @returns {Pick<RemoteQueueClient, 'lease' | 'leasedBy'>} The lease requests
 */
const leaseRequests = (baseUrl, call, seen, { memorySupported, fail }) => {
  // A lease call whose response never arrived may still have leased a job:
  // its retry carries the same id.
  /** @type {string | null} */
  let pendingLease = null;
  /**
   * Older primaries can advertise features on join and omit them here.
   * @param {{ features?: string[] }} result - The lease response
   * @returns {string[] | undefined} The advertised or previously seen features
   */
  const queueFeatures = result =>
    result?.features ?? seen.features ?? undefined;
  /**
   * Earlier primaries reject additional lease fields.
   * @returns {1 | undefined}
   * Undefined when the peer has not advertised rollout support.
   */
  const protocol = () =>
    seen.features?.includes(ROLLOUT_FEATURE) ? LEASE_PROTOCOL : undefined;

  /**
   * @param {LeaseRequest} request - Satellite readiness before the first join
   * @returns {Promise<{ providerLimits: Record<string, number> | undefined; pendingTerms?: undefined; } | { pendingTerms: string[]; providerLimits: Record<string, number> | undefined; }>}
   * The availability fields this peer can receive.
   */
  const availability = async request => {
    if (request.accounts && seen.features === null) {
      await call('GET', '/cluster/info', undefined, result => result?.features);
    }
    return termsOffer(request, seen.features?.includes(TERMS_FEATURE));
  };

  return {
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

      if (
        request.memory &&
        !memorySupported() &&
        request.memory.free < request.memory.ceiling
      ) {
        request.memoryBlocked?.(request.memory.ceiling);
        return null;
      }

      const offer = await availability(request);

      if (awaitsRules(request.rules, seen.features)) {
        return null;
      }

      const body = {
        ...offer,
        cpu: seen.features?.includes(CPU_FEATURE) ? request.cpu : undefined,
        memory: memorySupported() ? request.memory : undefined,
        protocol: protocol(),
        requestId: pendingLease,
        capacity: request.capacity ?? null,
        gpuCapacity: request.gpuCapacity ?? null,
        labels: request.labels,
        ...projectsOffer(request, seen.features),
        unavailable: request.unavailable,
        signedOut: request.signedOut,
      };
      const result = await call('POST', '/cluster/lease', body, queueFeatures);

      await recordHeldTerms(request, offer.pendingTerms, result?.heldTerms);
      pendingLease = null;

      const starts = await takesRules(result, request.rules, fail);

      return starts ? leasedJob(result, baseUrl, request) : null;
    },

    /**
     * This node's leased and running jobs with their lease tokens (executor
     * reattach after a restart).
     *
     * @returns {Promise<RemoteLeasedJob[]>} The jobs
     */
    async leasedBy() {
      const result = await call(
        'GET',
        '/cluster/leased',
        undefined,
        queueFeatures
      );

      return result.jobs;
    },
  };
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

  // A restarted executor may reach the queue before the background join.
  /** @type {{ features: string[] | null }} */
  const seen = { features: null };
  const call = noteFeatures(primary, seen);
  /**
   * @param {string} feature - A `PRIMARY_FEATURES` name
   * @returns {boolean} False until the feature is advertised.
   */
  const serves = feature => seen.features?.includes(feature) ?? false;
  const calls = leaseCalls(primary, serves);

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
     * Whether the primary advertises a feature.
     *
     * @param {string} feature - A `PRIMARY_FEATURES` name
     * @returns {boolean | null} Null before the primary has answered
     */
    supports: feature =>
      seen.features === null ? null : seen.features.includes(feature),

    /**
     * Asks for what this node keeps of the primary's projects and jobs.
     *
     * @param {string} [have] - The digest of the copy it has
     * @returns {Promise<unknown>} The primary's answer, to be checked
     */
    copy: have =>
      primary.request(
        'POST',
        '/cluster/copy',
        { have },
        { timeoutMs: COPY_TIMEOUT_MS }
      ),

    /**
     * Exercises the authenticated lease path without user jobs.
     * @returns {Promise<{ smoke: boolean }>} The primary's smoke acknowledgment.
     */
    smokeLease: () =>
      primary.request('POST', '/cluster/lease', {
        protocol: LEASE_PROTOCOL,
        smoke: true,
      }),
    /**
     * Sends this node's updates report and takes back its pending update
     * request and whether to check now.
     *
     * @param {{ report: unknown, request: unknown }} body - The report and
     * the state of the request this node works on
     * @returns {Promise<{ request: any, check: boolean }>} What to do
     */
    syncUpdates: body => primary.request('POST', '/cluster/updates', body),

    ...leaseRequests(primary.baseUrl, call, seen, {
      /**
       * Whether the primary accepts memory offers.
       *
       * @returns {boolean} True if the primary serves the memory pool.
       */
      memorySupported: () => serves(MEMORY_POOL_FEATURE),
      fail: calls.fail,
    }),
    ...calls,

    /**
     * The primary's git grant for a job this node holds: identity, signing
     * descriptor and credentials from its accounts and profiles.
     *
     * @param {string} id - The job
     * @param {string} leaseToken - The lease's fencing token
     * @param {GrantPurpose} purpose - Cloning for the job, pushing, or only
     * committing
     * @returns {Promise<GitGrant>} The grant
     */
    gitGrant: (id, leaseToken, purpose) =>
      primary.request(
        'POST',
        '/cluster/git/grant',
        leaseBody(id, leaseToken, { purpose })
      ),

    /** Read the primary’s confirmed landings without requesting a credential.
     * @param {string} id - Writable job
     * @param {string} leaseToken - Active lease
     * @returns {Promise<unknown>} Repository evidence for validation */
    gitPublications: (id, leaseToken) =>
      primary.request(
        'POST',
        '/cluster/git/grant',
        leaseBody(id, leaseToken, { purpose: 'publications' })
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

    ...recorders(primary, serves),
  };
};

/** @param {output<typeof launchLimits>} limits - Current snapshot
 * @returns {object} Fields older primaries accept */
function legacyLimits({ cpu: _cpu, ...limits }) {
  return limits;
}
