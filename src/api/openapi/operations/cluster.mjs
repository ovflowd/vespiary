import {
  completeBody,
  failBody,
  joinBody,
  leaseBody,
  leaseRefBody,
  nodeBody,
  runningBody,
  samplesBody,
  usageBody,
} from '#cluster/schemas.mjs';
import {
  applyBody,
  checkBody,
  nodeParams,
  syncBody,
} from '#updates/schemas.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, NODE, NODE_OR_READ, READ } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

const LEASED =
  'For a job this node holds, with the lease token it got; a node that lost the lease is refused.';

/**
 * A satellite protocol call: a node token, never on a satellite.
 *
 * @param {string} name - The path after `/cluster/`
 * @param {Pick<Operation, 'id' | 'summary' | 'body'> & Partial<Operation>}
 * rest - Its id, summary, body and anything else
 * @returns {Operation} The operation
 */
const protocol = (name, rest) => ({
  method: 'POST',
  path: `${V1}/cluster/${name}`,
  tag: 'Cluster',
  roles: NODE,
  ...rest,
});

/** @type {Operation[]} */
const CLUSTER = [
  {
    method: 'GET',
    path: `${V1}/cluster/status`,
    id: 'getClusterStatus',
    tag: 'Cluster',
    summary: 'Read the cluster',
    description:
      "The nodes, their health and the leader, with each satellite's tunnel.",
    roles: READ,
  },
  {
    method: 'GET',
    path: `${V1}/cluster/info`,
    id: 'getClusterInfo',
    tag: 'Cluster',
    summary: 'Read this instance',
    description:
      "Its name, version, node id and mode, whether it leads, and a `node` token's own node.",
    roles: NODE_OR_READ,
  },
  protocol('join', {
    id: 'joinCluster',
    summary: 'Join as a satellite',
    description:
      'Registers the node the token belongs to, or the one it names the first time. The first platform a token joins with stays its own, since a Mac leases local-model jobs only: a join that reports another answers 409.',
    body: joinBody,
  }),
  protocol('node', {
    id: 'reportNode',
    summary: "Report a satellite's stats",
    body: nodeBody,
  }),
  protocol('lease', {
    id: 'leaseJob',
    summary: 'Lease a job',
    description:
      'Answers `{ "job": null }` when nothing fits. A Mac gets local-model jobs only, whatever limits it sends. A retry with the same `requestId` gets the lease the lost answer carried.',
    body: leaseBody,
  }),
  {
    method: 'GET',
    path: `${V1}/cluster/leased`,
    id: 'listLeasedJobs',
    tag: 'Cluster',
    summary: 'List the jobs this satellite holds',
    roles: NODE,
  },
  protocol('heartbeat', {
    id: 'heartbeatJob',
    summary: 'Renew a lease',
    description: LEASED,
    body: leaseRefBody,
  }),
  protocol('running', {
    id: 'markJobRunning',
    summary: 'Mark a leased job running',
    description: LEASED,
    body: runningBody,
  }),
  protocol('complete', {
    id: 'completeJob',
    summary: 'Complete a leased job',
    description: `${LEASED} Revokes the job's agent token.`,
    body: completeBody,
  }),
  protocol('fail', {
    id: 'failJob',
    summary: 'Fail a leased job',
    description: `${LEASED} Revokes the job's agent token.`,
    body: failBody,
  }),
  protocol('usage', {
    id: 'recordUsage',
    summary: 'Record token usage',
    body: usageBody,
  }),
  protocol('samples', {
    id: 'recordSamples',
    summary: 'Record resource samples',
    body: samplesBody,
  }),
  protocol('updates', {
    id: 'syncUpdates',
    tag: 'Updates',
    summary: "Sync a satellite's versions and update request",
    body: syncBody,
  }),
];

/** @type {Operation[]} */
const UPDATES = [
  {
    method: 'GET',
    path: `${V1}/updates`,
    id: 'listUpdates',
    tag: 'Updates',
    summary: 'List versions per node',
    description:
      'Every node with its last report (the agent CLIs, system tools and Vespiary it runs, and what is newer) and its pending request.',
    roles: READ,
  },
  {
    method: 'POST',
    path: `${V1}/updates/check`,
    id: 'checkUpdates',
    tag: 'Updates',
    summary: 'Check for newer versions',
    description: 'Checks this node now, or asks `node` to on its next round.',
    roles: ADMIN,
    body: checkBody,
    status: 202,
  },
  {
    method: 'POST',
    path: `${V1}/updates/apply`,
    id: 'applyUpdate',
    tag: 'Updates',
    summary: 'Update an agent CLI on a node',
    description:
      '`confirm` repeats `target`, so an update is never one stray click. The node is drained, unless it already was, until the update ends. With `now` the request is refused while a job on that node uses the CLI; with `after-drain` the node waits until none does. See the updates guide for the whole sequence.',
    roles: ADMIN,
    body: applyBody,
    status: 202,
  },
  {
    method: 'DELETE',
    path: `${V1}/updates/requests/:id`,
    id: 'cancelUpdate',
    tag: 'Updates',
    summary: "Cancel a node's pending update",
    description:
      "This node's own request closes at once (204). Another node's is marked (202): it stays drained until that node lets go of the request, or reports the install it had started.",
    roles: ADMIN,
    params: nodeParams,
    status: [204, 202],
  },
];

/** @type {Operation[]} */
export const CLUSTER_OPERATIONS = [...CLUSTER, ...UPDATES];
