import { catalogRequest } from '#api/routes/catalog.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

/** @type {Operation[]} */
export const CATALOG_OPERATIONS = [
  {
    method: 'GET',
    path: `${V1}/mcp-servers`,
    id: 'getAgentCatalog',
    tag: 'Settings',
    summary: 'Review MCP servers, skill hubs and pins',
    roles: ADMIN,
  },
  {
    method: 'POST',
    path: `${V1}/mcp-servers`,
    id: 'changeAgentCatalog',
    tag: 'Settings',
    summary: 'Manage MCP policies, verified installs and hub bundles',
    roles: ADMIN,
    description:
      'For save and sync include the MCP terms challenge. For install include a skill challenge for the bundled vespiary collection or a marketplace challenge for custom hubs. Supply challengeId, accepted and termsVersion alongside the action. To save, replace or remove an installed server, supply its current revision as reviewedRevision. Omit it only for a new server. To remove a skill, supply the installed hub and checksum. Missing or stale installation details return HTTP 409. Review source, launch and tool changes before installing another version. Existing scope and policies for matching tools are preserved.',
    body: catalogRequest,
  },
];
