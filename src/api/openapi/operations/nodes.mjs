import { samplesQuery } from '#api/query-schemas.mjs';
import { joinTokenBody } from '#api/routes/node-join.mjs';
import { idParams } from '#api/validation.mjs';
import {
  contentQuery,
  lsQuery,
  policyBody,
  putQuery,
  statQuery,
} from '#cluster/files/routes.mjs';
import { holdParams, queuedParams } from '#cluster/files/waiting-routes.mjs';
import { forwardBody } from '#cluster/schemas.mjs';
import { reportQuery, runBody } from '#janitor/routes.mjs';
import { capabilityChangeSchema, labelChangeSchema } from '#services/nodes.mjs';

import { executorQuery } from '../../query-schemas.mjs';
import { V1 } from '../constants.mjs';
import { ADMIN, READ } from '../roles.mjs';
import { NODE_LIMITS } from './node-limits.mjs';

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
  person: 'may `operate` in every project',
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
    path: `${V1}/nodes/forwards`,
    id: 'listNodeForwards',
    tag: 'Nodes',
    summary: 'List the SSH connections to nodes',
    description:
      'The connections this primary holds to machines that cannot open it, which `vespiary nodes add --ssh` sets up. Each has the `id` of the token it belongs to, the `nodeId` (null until the machine joined), the token’s label as `name`, the `target` such as `me@203.0.113.7`, its `state` (`connecting`, `connected` or `down`), `since` when, and as `error` why it is down and what to do about it. Never a key.',
    roles: ADMIN,
  },
  {
    method: 'PATCH',
    path: `${V1}/nodes/:id/forward`,
    id: 'setNodeForward',
    tag: 'Nodes',
    summary: 'Move or end the SSH connection to a node',
    description:
      'With where the machine is now as `forward`, in the shape of `POST /nodes/join-tokens`, the primary tries it at once, also if nothing changed. The answer has the `publicKey` the machine has to let in, which stays the same. With null the connection ends and its key is deleted, for a node that can open the primary itself. A 404 for a node without such a connection. Audited as `node.forward`.',
    roles: ADMIN,
    params: idParams,
    body: forwardBody,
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
  ...NODE_LIMITS,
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
  {
    method: 'GET',
    path: `${V1}/nodes/:id/tunnel`,
    id: 'getNodeTunnel',
    tag: 'Nodes',
    summary: "Read a satellite's tunnel",
    description:
      "What this node saw of the satellite's tunnel since it started, kept in memory only: its `state` (`connected`, `reconnecting` within the grace period, or `down`), since when, the address it connects from, its version and the ops it announced (null for a node not seen since this node started), the ping round trips (`latency`: last, average and 95th percentile of the last 40), the last pong, the calls in flight, `reconnects` and the last 10 `disconnects` with a short `reason`, `traffic` (frames and bytes each way), the calls this node made by op (`calls`) and the satellite's own by path (`requests`), each with how many got an error answer (4xx included) or timed out, the `cluster.tunnel` `timings` in force, and as `forward` the SSH connection the tunnel goes through, if there is one, as `GET /cluster/status` has it. Never a payload or a token. A member or standalone node is a 409, and a node that holds no tunnels (a satellite) a 503.",
    roles: ADMIN,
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
    method: 'PATCH',
    path: `${V1}/nodes/:id/labels`,
    id: 'setNodeLabels',
    tag: 'Nodes',
    summary: "Set a satellite's labels",
    description:
      'Replaces every label, as `{ "labels": ["gpu"] }`. A satellite brings its labels when it first joins; what it sends later is not used. Other nodes are refused: they take theirs from their own `cluster.labels`.',
    roles: ADMIN,
    params: idParams,
    body: labelChangeSchema,
  },
  {
    method: 'DELETE',
    path: `${V1}/nodes/:id`,
    id: 'removeNode',
    tag: 'Nodes',
    summary: 'Remove a node',
    description:
      'Also revokes the `node` tokens the node joined with, so a satellite needs a new token to come back. A 409 while it holds jobs, and then its tokens stay valid.',
    roles: ADMIN,
    params: idParams,
    status: 204,
  },
  {
    method: 'POST',
    path: `${V1}/nodes/join-tokens`,
    id: 'createNodeJoinToken',
    tag: 'Nodes',
    summary: 'Create a token for a new node, with its join command',
    description:
      'A `node` token audited as `token.create` and the `vespiary init --join` command for the new machine, with the token in it, one option a line. The token is a code for one machine: `init` swaps it for the node’s own token (`POST /cluster/node-token`), the first join ends it, and unused it stops after 24 hours. `ttlSec` is how long the node works, counted from its join. With an API token, code and node end when that token does at the latest, and a code nobody has joined with yet stops when the token is revoked. Set `name` for both the token label and node name. Omit it for a generated token label and a node name based on the joining machine’s hostname. The token is in this answer only. The URL is `url`, else `instance.publicUrl`, else the first dashboard origin, else the address the request came to; `warnings` says when other machines could not use it, and when the API token ends the node sooner than asked. For a machine that cannot open this primary, `forward` says where it is over SSH: `host`, `port`, `user` and its ed25519 `hostKey`. This primary then connects to it and keeps the connection open, the URL is the machine’s own end of it, `http://127.0.0.1:17700`, and the answer has the `publicKey` that the machine has to let in as `forward`. A satellite takes no nodes (409).',
    roles: ADMIN,
    body: joinTokenBody,
    status: 201,
  },
  {
    method: 'GET',
    path: `${V1}/executor`,
    id: 'getExecutor',
    tag: 'Nodes',
    summary: "Read this node's executor",
    description:
      'Its launcher, capacity and running jobs, and `ready` (`notReady` says why not). `jobCapacity` says where `capacity` comes from, as `GET /cluster/status` does for every node. With `probe`, an admin also gets `probe`: what a job needs, tried now on a job folder made for this, as the agent user where jobs run as one.',
    roles: READ,
    projects: 'scoped',
    query: executorQuery,
  },
  {
    method: 'GET',
    path: `${V1}/janitor/report`,
    id: 'getJanitorReport',
    tag: 'Nodes',
    summary: "Read a node's last disk report",
    description:
      "This node's, or with `node` (an id or a name) another's: a member's from the shared store, a satellite's over its tunnel (503 while it has none here, 409 when it runs a Vespiary too old to answer). `waits` is true while this node cleans up no files because its database does not know the old ones: a real pass keeps the database.",
    roles: READ,
    projects: 'whole',
    query: reportQuery,
  },
  {
    method: 'POST',
    path: `${V1}/janitor/run`,
    id: 'runJanitor',
    tag: 'Nodes',
    summary: 'Run the janitor on a node',
    description:
      'A dry run unless `apply` is true. `full` forces a full pass, which the scheduled runs make only now and then. `node` (an id or a name) runs it on a satellite, over its tunnel; another member runs its own (409). A real pass is audited as `janitor.run`, with its `error` when it failed, since a satellite that did not answer in time may have cleaned up already.',
    roles: ADMIN,
    person: 'may `operate` in every project',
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
    projects: 'scoped',
  },
  {
    method: 'GET',
    path: `${V1}/environment`,
    id: 'getEnvironment',
    tag: 'Nodes',
    summary: "Read what this node's daemon runs with",
    description:
      "Its user, platform and `PATH`, and what its config resolved to with its environment applied: `home`, `configFile`, `masterKeyFile`, the `executor` agent user and socket, and the `cluster` mode, capacity and labels, and `foreignEntries`: the programs and settings of the daemon's user that belong to another user, as its start found them and that are still there (`null` without an agent user, and until the start has looked). `vespiary doctor` checks with these instead of its own shell's, since a service's environment (such as `VESPIARY_AGENT_USER` in a systemd unit) never reaches the shell. Desktop daemons also report folder access checks, including a temporary directory probe in each inbox. Only available through the local admin socket or Windows named pipe. Over TCP even an admin gets `E_FORBIDDEN`.",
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
  {
    method: 'GET',
    path: `${V1}/nodes/:id/files/queue`,
    id: 'listQueuedNodeDrops',
    tag: 'Files',
    summary: 'List the drops waiting for a node that is away',
    description:
      'Drops for a satellite that was asleep or offline, sent when its tunnel is back, for up to 7 days.',
    roles: ADMIN,
    params: idParams,
  },
  {
    method: 'DELETE',
    path: `${V1}/nodes/:id/files/queue/:drop`,
    id: 'cancelQueuedNodeDrop',
    tag: 'Files',
    summary: 'Cancel a drop waiting for a node',
    roles: ADMIN,
    params: queuedParams,
  },
  {
    method: 'GET',
    path: `${V1}/files/held`,
    id: 'listHeldFiles',
    tag: 'Files',
    summary: 'List the drops and fetches waiting for the person on this node',
    description:
      'Only the node itself answers this, never over its tunnel: a primary cannot accept for a satellite.',
    roles: ADMIN,
  },
  {
    method: 'POST',
    path: `${V1}/files/held/:hold/accept`,
    id: 'acceptHeldFile',
    tag: 'Files',
    summary: 'Land a held drop, or allow a held fetch for 25 hours',
    roles: ADMIN,
    params: holdParams,
    body: 'none',
  },
  {
    method: 'POST',
    path: `${V1}/files/held/:hold/reject`,
    id: 'rejectHeldFile',
    tag: 'Files',
    summary: 'Delete a held drop, or refuse a held fetch',
    roles: ADMIN,
    params: holdParams,
    body: 'none',
  },
];

/** @type {Operation[]} */
export const NODE_OPERATIONS = [...NODES, ...FILES];
