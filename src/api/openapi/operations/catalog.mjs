import { catalogRequest } from '#api/routes/catalog.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN } from '../roles.mjs';
/** @type {import('../types.d.ts').Operation[]} */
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
      'For save and sync include the MCP terms challenge. For install include a skill challenge for the bundled vespiary collection or a marketplace challenge for custom hubs. Supply challengeId, accepted and termsVersion alongside the action. To save an existing server, supply its current revision as reviewedRevision. Omit it for a new server. A mismatch returns HTTP 409. Installing another version keeps existing scope and policies for matching tools. After reviewing changes to the source, launch settings or tools, pass the installed server revision as reviewedRevision.',
    body: catalogRequest,
  },
];
