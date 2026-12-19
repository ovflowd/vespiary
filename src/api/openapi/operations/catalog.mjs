import { catalogBody } from '#services/catalog.mjs';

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
    body: catalogBody,
  },
];
