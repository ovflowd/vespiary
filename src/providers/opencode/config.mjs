import { isOpencodeV1 } from './models.mjs';

/** @import { OpencodeConfigInput } from '../types.d.ts' */

/**
 * Inline OpenCode config with the Vespiary MCP server. v2 nests servers under
 * `mcp.servers`; v1 keys them directly. Read-only v1 runs also deny edits
 * in the config.
 *
 * @param {OpencodeConfigInput} input - Detected version, model, MCP target and
 * job mode
 * @returns {Record<string, any>} The config document
 */
export const opencodeConfig = input => {
  /** @type {Record<string, any>} */
  const config = {};
  if (input.model) {
    config.model = input.model;
  }

  const v1 = isOpencodeV1(input.version);
  if (input.mcp) {
    const server = {
      type: 'remote',
      url: input.mcp.url,
      headers: { Authorization: `Bearer ${input.mcp.token}` },
    };
    config.mcp = v1
      ? { vespiary: { ...server, enabled: true } }
      : { servers: { vespiary: server } };
  }

  if (v1 && input.mode === 'ro') {
    config.permission = { edit: 'deny' };
  }

  return config;
};
