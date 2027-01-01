import { idParams } from '#api/validation.mjs';
import { nodeLimitsSchema } from '#config/node-limits.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, READ } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

/** @type {Operation[]} */
export const NODE_LIMITS = [
  {
    method: 'GET',
    path: `${V1}/nodes/:id/limits`,
    id: 'getNodeLimits',
    tag: 'Nodes',
    summary: "Read a node's limits",
    description:
      'As `values`, what the dashboard set for this node over its own config and settings: `jobs` at once, `maxTotal` and `reserveForHost` of the memory pool, `loadPerCpu`, and per job `memoryMax`, `cores` and `tasksMax`. As `report`, what the node says: its `own` values, the `applied` ones, those `inForce`, the installed `unit` that bounds its jobs where it has one, the names of the values `above` it, and as `problem` why it takes none. Null from a node that is too old to take any.',
    roles: READ,
    params: idParams,
  },
  {
    method: 'PUT',
    path: `${V1}/nodes/:id/limits`,
    id: 'setNodeLimits',
    tag: 'Nodes',
    summary: "Set a node's limits",
    description:
      "Replaces what the dashboard set for this node, so a value left out goes back to the node's own, and `{}` clears all. The node applies it without a restart, a satellite with its next heartbeat or when it is back. Needs a fresh passkey in the dashboard; no API token may. Values the node's machine cannot give are refused. 409 for a node too old to take them, and on a satellite. Audited as `node.limits`.",
    roles: ADMIN,
    params: idParams,
    body: nodeLimitsSchema,
  },
];
