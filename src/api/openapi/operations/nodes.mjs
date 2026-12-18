import { idParams, samplesQuery } from '#api/helpers.mjs';
import {
  contentQuery,
  lsQuery,
  policyBody,
  putQuery,
  statQuery,
} from '#cluster/files/routes.mjs';
import { runBody } from '#janitor/index.mjs';
import { capabilityChangeSchema } from '#services/nodes.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, READ } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

/**
 * Draining and undraining share their shape.
 *
 * @param {'drain' | 'undrain'} action - The action
 * @param {string} summary - What it does
 * @param {string} description - The details
 * @returns {Operation} The operation
 */
const drain = (action, summary, description) => ({
  method: 'POST',
  path: `${V1}/nodes/:id/${action}`,
  id: `${action}Node`,
  tag: 'Nodes',
  summary,
  description,
  roles: ADMIN,
  params: idParams,
  body: 'none',
});

/** @type {Operation[]} */
const NODES = [
  {
    method: 'GET',
    path: `${V1}/nodes`,
    id: 'listNodes',
    tag: 'Nodes',
    summary: 'List the nodes',
    description: 'With their health and the number of jobs each runs.',
    roles: READ,
  },
  {
    method: 'GET',
    path: `${V1}/nodes/:id`,
    id: 'getNode',
    tag: 'Nodes',
    summary: 'Read a node',
    roles: READ,
    params: idParams,
  },
  {
    method: 'GET',
    path: `${V1}/nodes/:id/samples`,
    id: 'getNodeSamples',
    tag: 'Nodes',
    summary: "Read a node's resource samples",
    roles: READ,
    params: idParams,
    query: samplesQuery,
  },
  {
    method: 'GET',
    path: `${V1}/nodes/:id/live`,
    id: 'getNodeLive',
    tag: 'Nodes',
    summary: 'Ask a node how it is',
    description:
      'Its health and status, asked now: this node directly, a satellite over its tunnel. A node that holds no tunnels answers 503.',
    roles: READ,
    params: idParams,
  },
  drain(
    'drain',
    'Drain a node',
    'It finishes its jobs and leases no new ones.'
  ),
  drain(
    'undrain',
    'Undrain a node',
    'A 409 while an update of the node is pending (see the updates guide).'
  ),
  {
    method: 'PATCH',
    path: `${V1}/nodes/:id/capabilities`,
    id: 'setNodeCapabilities',
    tag: 'Nodes',
    summary: "Switch a node's capabilities on or off",
    description:
      'For example `{ "enable": ["files"], "disable": ["agents"] }`.',
    roles: ADMIN,
    params: idParams,
    body: capabilityChangeSchema,
  },
  {
    method: 'DELETE',
    path: `${V1}/nodes/:id`,
    id: 'removeNode',
    tag: 'Nodes',
    summary: 'Forget a node',
    roles: ADMIN,
    params: idParams,
    status: 204,
  },
  {
    method: 'GET',
    path: `${V1}/executor`,
    id: 'getExecutor',
    tag: 'Nodes',
    summary: "Read this node's executor",
    description:
      'Its launcher, capacity and running jobs, and `ready` (`notReady` says why not). `jobCapacity` says where `capacity` comes from, as `GET /cluster/status` does for every node.',
    roles: READ,
  },
  {
    method: 'GET',
    path: `${V1}/janitor/report`,
    id: 'getJanitorReport',
    tag: 'Nodes',
    summary: "Read this node's last disk report",
    roles: READ,
  },
  {
    method: 'POST',
    path: `${V1}/janitor/run`,
    id: 'runJanitor',
    tag: 'Nodes',
    summary: 'Run the janitor on this node',
    description:
      'A dry run unless `apply` is true. `full` forces a full pass, which the scheduled runs make only now and then.',
    roles: ADMIN,
    body: runBody,
  },
  {
    method: 'GET',
    path: `${V1}/metrics/overview`,
    id: 'getMetricsOverview',
    tag: 'Nodes',
    summary: 'Read host and job metrics',
    description:
      'What the dashboard and `vespiary metrics` show for the node that answers.',
    roles: READ,
  },
  {
    method: 'GET',
    path: `${V1}/environment`,
    id: 'getEnvironment',
    tag: 'Nodes',
    summary: "Read what this node's daemon runs with",
    description:
      "Its user, platform and `PATH`, and what its config resolved to with its environment applied: `home`, `configFile`, `masterKeyFile`, the `executor` agent user and socket, and the `cluster` mode, capacity and labels. `vespiary doctor` checks with these instead of its own shell's, since a service's environment (such as `VESPIARY_AGENT_USER` in a systemd unit) never reaches the shell. Only over the daemon's unix socket: over TCP even an admin gets `E_FORBIDDEN`.",
    roles: ADMIN,
    socketOnly: true,
  },
];

/** @type {Operation[]} */
const FILES = [
  {
    method: 'GET',
    path: `${V1}/nodes/files`,
    id: 'listFileNodes',
    tag: 'Files',
    summary: 'List the nodes that share files',
    description: 'With their roots and policy.',
    roles: ADMIN,
  },
  {
    method: 'GET',
    path: `${V1}/nodes/:id/files`,
    id: 'getNodeFiles',
    tag: 'Files',
    summary: "Read a node's shared roots and policy",
    roles: ADMIN,
    params: idParams,
  },
  {
    method: 'GET',
    path: `${V1}/nodes/:id/files/ls`,
    id: 'listNodeFolder',
    tag: 'Files',
    summary: "List a folder in a node's shared root",
    roles: ADMIN,
    params: idParams,
    query: lsQuery,
  },
  {
    method: 'GET',
    path: `${V1}/nodes/:id/files/stat`,
    id: 'statNodeEntry',
    tag: 'Files',
    summary: "Describe an entry in a node's shared root",
    description: 'With `hash=1`, its SHA-256 too.',
    roles: ADMIN,
    params: idParams,
    query: statQuery,
  },
  {
    method: 'GET',
    path: `${V1}/nodes/:id/files/content`,
    id: 'fetchNodeFile',
    tag: 'Files',
    summary: 'Fetch a file from a node',
    description:
      'Through the primary. The answer is the bytes, with their SHA-256 in `x-vespiary-sha256`.',
    roles: ADMIN,
    params: idParams,
    query: contentQuery,
    produces: 'binary',
  },
  {
    method: 'PUT',
    path: `${V1}/nodes/:id/files/content`,
    id: 'dropNodeFile',
    tag: 'Files',
    summary: "Drop a file into a node's inbox",
    description:
      'The `application/octet-stream` body, up to 256 MiB, becomes a new file named `name` in an inbox root.',
    roles: ADMIN,
    params: idParams,
    query: putQuery,
    body: 'binary',
  },
  {
    method: 'PATCH',
    path: `${V1}/nodes/:id/files/policy`,
    id: 'setNodeFilePolicy',
    tag: 'Files',
    summary: "Narrow what the primary does with a node's roots",
    roles: ADMIN,
    params: idParams,
    body: policyBody,
  },
];

/** @type {Operation[]} */
export const NODE_OPERATIONS = [...NODES, ...FILES];
