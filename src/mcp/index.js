import { registerMcpRoutes } from "./server.js";

export { buildMcpServer, RESOURCES, TOOLS, toolsFor } from "./server.js";

/**
 * MCP server at `/mcp` on every node (stateless, so a cluster can answer from anywhere).
 * @returns {import('../modules.js').Module}
 */
export function createModule() {
  return {
    name: "mcp",
    async rootRoutes(app, ctx) {
      await registerMcpRoutes(app, ctx);
    },
  };
}
