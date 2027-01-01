import {
  completeBody,
  copyBody,
  failBody,
  joinBody,
  leaseBody,
  leaseRefBody,
  nodeBody,
  runningBody,
  samplesBody,
  recordsBody,
  swapBody,
  usageBody,
  tunnelQuery,
} from '#cluster/schemas.mjs';
import { releaseParams } from '#updates/releases.mjs';
import { rolloutBody } from '#updates/rollout/plan.mjs';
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
      "The nodes, their health and the leader, with each satellite's tunnel. A satellite that cannot open this node has as `forward` the SSH connection this node holds to it: its `target`, its `state` (`connecting`, `connected` or `down`), `since` when, and as `error` why it is down and what to do about it. Each node's `capacity` is the `cluster.capacity` its config sets, or null; `jobCapacity` is the limit it applies (`limit`) and where it comes from (`source`: `dashboard` for what the dashboard set for the node, `node` for its own `cluster.capacity`, `settings` for `swarm.maxConcurrentJobs`, `capabilities` without `agents`), less `runnerSlots`. A satellite reads its own settings and reports this in its heartbeat; from an older one `limit` is null unless its `cluster.capacity` is set. `build` is a short id of the code a node runs, and `sameBuild` whether it is this node's; both are null for a node that does not report it, such as an older satellite or a member sharing PostgreSQL. Other code is a warning only and never stops leasing. On a satellite, its own node has the rules of its primary as `primaryRules`, in the shape of the settings, or null if it has none, and `stats.rulesProblem` says why it could not apply the last ones.",
    roles: READ,
  },
  {
    method: 'GET',
    path: `${V1}/cluster/info`,
    id: 'getClusterInfo',
    tag: 'Cluster',
    summary: 'Read this instance',
    description:
      "Its name, version, build id, node id and mode, whether it leads, and a `node` token's own node.",
    roles: NODE_OR_READ,
  },
  {
    method: 'GET',
    path: `${V1}/cluster/tunnel/sessions`,
    id: 'listTunnelSessions',
    tag: 'Cluster',
    summary: 'List local tunnel sessions',
    description:
      'Newest connections first, including sessions active during the requested hours (zero for all retained history), with last-hour activity per node. Set `view=nodes` to page by node with its latest session and twelve uptime intervals spanning the selected range (`from` to `to`).',
    roles: ADMIN,
    query: tunnelQuery,
  },
  {
    method: 'GET',
    path: `${V1}/cluster/tunnel`,
    id: 'getOwnTunnel',
    tag: 'Cluster',
    summary: 'Read the local tunnel endpoint',
    description:
      "On a satellite, its end of the tunnel to the primary, kept in memory only: `state` (`waiting` until the satellite first joins, then `connecting`, `connected` or `reconnecting`, and `stopped` once it stops), the primary's tunnel URL, since when it is up, the primary's pings (`heartbeat`), the reconnect backoff (`retry`: failures in a row, the wait and when the next try is), the last connection error, and the same `reconnects`, `disconnects`, `traffic`, `calls` and `requests` as `GET /nodes/:id/tunnel`. With `cluster.transport: https` only `transport` and `primary`. On a member or standalone node, `transport: hub` gives the listening state, WebSocket URL, authentication method, connected count, satellites with latency, last reconnect and `forward` as in `GET /cluster/status`, recent connection events and in-memory traffic since startup for the last hour, day and week. Traffic includes startedAt (Unix ms) for the in-memory tracker. Each traffic window (hour, day, week) includes from (Unix ms) and intervalMs (3 minutes, 1 hour or 6 hours respectively). Each calls (operation) or requests (METHOD /path) row includes series (completion counts from oldest interval to current), lastSeen (Unix ms), bytesIn and bytesOut (associated hub frame bytes including retries), and p50Ms and p95Ms (nearest rank of up to 40 recent durations including waits, null without samples). Window errors include failed and timedOut calls. A plain GET: the tunnel itself opens on the primary as a WebSocket upgrade of the same path.",
    roles: ADMIN,
  },
  protocol('node-token', {
    id: 'swapJoinCode',
    summary: "Swap a join code for the node's token",
    description:
      'Called with the code from `POST /nodes/join-tokens`. Answers `{ "token": "..." }`, with the same label and the same maker, audited as `token.create` with the caller’s address. The code works until a machine joins, so a lost answer can be asked for again, which ends the token of the swap before. The first join ends the code. Until it joins, the new token ends with the code. For any other `node` token the answer is `{ "token": null }`: the machine keeps the one it has.',
    body: swapBody,
  }),
  protocol('join', {
    id: 'joinCluster',
    summary: 'Join as a satellite',
    description:
      'Registers the node the token belongs to, or the one it names the first time. With `nameFromHost`, the primary keeps the registered name or picks a free variant of the proposed name on first join. It does the same for a name that means another node or reads like a node id, so use the name in the answer. The first platform a token joins with stays its own, since a Mac leases local-model jobs only: a join that reports another answers 409.',
    body: joinBody,
  }),
  protocol('node', {
    id: 'reportNode',
    summary: "Report a satellite's stats",
    description:
      "Its host stats, under `jobCapacity` the job limit it applies, which comes from its own settings, under `build` the id of the code it runs, under `agentUser` whether it can run Git hooks, under `rulesProblem` why it could not apply this node's rules, or null, and under `logins` the accounts it signed in from this node: each `id`, whether it is `signedIn` there, and as `problem` why it does not follow this node's in everything, or null. Under `agents` it lists its agent CLIs, once it has looked: each `id`, whether it is `enabled`, under `detected` whether it is `installed`, its `version` and whether it is `authenticated`, left out when the CLI can't tell, and under `login` whether a missing login is `needed` there. `GET /nodes` and `GET /cluster/status` show them in the node's `stats`. The answer carries the rules as `rules`, in the shape of the settings: the command gate, the approval timeout and the job time limit. For each reported account, `accounts.byId` has its label, weight, switch and accepted terms, `deleted`, or null for one this node does not know. `accounts.primary` is the id the node keeps them under. `limits` is what this node's dashboard set for the satellite (`GET /nodes/:id/limits`), empty when nothing is set; its report of them is under `nodeLimits` in the stats.",
    body: nodeBody,
  }),
  protocol('lease', {
    id: 'leaseJob',
    summary: 'Lease a job',
    description:
      'Answers `{ "job": null }` when nothing fits. A Mac gets local-model jobs only, whatever limits it sends, and a node that reported no agent user gets no writing job that runs Git hooks. The project carries the checks and pre-push hooks its jobs run, those from the settings also as `gitRules`, `hookEgress` says how far the primary lets those hooks reach, and `rules` are those `reportNode` answers. A retry with the same `requestId` gets the lease the lost answer carried.',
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
  protocol('waits', {
    id: 'jobWaits',
    summary: 'Count what a leased job waits for',
    description: `${LEASED} Answers the job's open sub-jobs and pending approvals, which its node asks before it stops a job that does nothing.`,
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
    description:
      'Snapshots require the original lease token and attempt. After settlement or history deletion, only the original node may submit the final snapshot or retry that same report.',
    body: usageBody,
  }),
  protocol('samples', {
    id: 'recordSamples',
    summary: 'Record resource samples',
    body: samplesBody,
  }),
  protocol('records', {
    id: 'recordBatch',
    summary: 'Record usage and resource samples together',
    description:
      'A node sends what it collected, numbered per start of its daemon: a batch sent twice is saved once. Skipped are records of a job the node does not hold, samples of another node or of the orchestrator, and samples older than an hour. Final usage is not taken here.',
    body: recordsBody,
  }),
  protocol('copy', {
    id: 'readNodeCopy',
    summary: 'Read what a node keeps of the primary',
    description:
      'The projects and jobs that concern the calling node, by a list of allowed fields: its projects with id and name, the jobs it holds and the newest 50 it finished with title and times, and the queued jobs of those projects it could take, without title, only if it reported an agent user. Answers `{ "unchanged": true }` when `have` is the digest of what it would send, else `{ "digest": "...", "copy": { "projects": [], "jobs": [], "cut": false } }`.',
    body: copyBody,
  }),
  {
    method: 'GET',
    path: `${V1}/cluster/primary-view`,
    id: 'getPrimaryView',
    tag: 'Cluster',
    summary: "Read a satellite's copy of its primary",
    description:
      'On a satellite: `primary`, when it last answered (`answeredAt`), whether that is more than 3 minutes ago (`stale`) and the `copy` of its projects and jobs, both null without one. Read only. Any other node answers 409.',
    roles: ADMIN,
  },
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
    method: 'POST',
    path: `${V1}/updates/cluster`,
    id: 'clusterUpdate',
    tag: 'Updates',
    summary: 'Preview, start or control a rolling Vespiary update',
    roles: ADMIN,
    body: rolloutBody,
  },
  {
    method: 'GET',
    path: `${V1}/updates/releases/:component`,
    id: 'listReleases',
    tag: 'Updates',
    summary: 'List recent release notes for Vespiary or an agent CLI',
    description:
      'Reads cached public GitHub releases on demand. Returns an empty list when upstream notes are unavailable.',
    roles: READ,
    params: releaseParams,
  },
  {
    method: 'GET',
    path: `${V1}/updates`,
    id: 'listUpdates',
    tag: 'Updates',
    summary: 'List versions per node',
    description:
      'Every node with its last report (the agent CLIs, system tools and Vespiary it runs, what is newer, and in `items[].advisories` the known security advisories of the installed versions, with `report.advisories` saying how that lookup went) and its pending request.',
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
    summary: 'Update an agent CLI, the system packages or Node.js on a node',
    description:
      '`confirm` repeats `target`, so an update is never one stray click. If an agent’s acknowledged terms have changed, an owner must review the new version before the node drains. The node is drained, unless it already was, until the update ends. With `now` the request is refused while a job on that node uses the CLI; with `after-drain` the node waits until none does. `system:packages` upgrades, with apt through the root helper `vespiary install system-updates` installs, the allowlisted packages the node last reported; it takes no `version`, files an `updates.system` approval (its ref is in `request.approval`), and drains the node only once that is approved, then waits for every job there. `system:node` does the same for a Node.js from a nodejs.org release folder behind a link: the helper downloads the latest release of its major line the node reported (a `version`, if given, must be that one), checks it against the Node.js release keys, unpacks it beside the installed one and switches the links; the daemon runs it after a restart. See the updates guide for the whole sequence.',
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
      "This node's own request closes at once (204), as does a system package upgrade still waiting for its approval, which is withdrawn. Another node's is marked (202): it stays drained until that node lets go of the request, or reports the install it had started.",
    roles: ADMIN,
    params: nodeParams,
    status: [204, 202],
  },
];

/** @type {Operation[]} */
export const CLUSTER_OPERATIONS = [...CLUSTER, ...UPDATES];
