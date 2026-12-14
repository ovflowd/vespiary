import { registerMcpRoutes } from './server.mjs';

/** @import { Module } from '#src/types.d.ts' */

/**
 * The MCP server at `/mcp` on every node (stateless, so a cluster can answer
 * from anywhere).
 *
 * @returns {Module} The MCP module
 */
export const createMcpModule = () => ({
  name: 'mcp',
  rootRoutes: registerMcpRoutes,
});
