import { after, before } from 'node:test';

import { allowToken } from '#test/allow-token.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { connect } from '#test/mcp-client.mjs';
import { createProject } from '#test/services.mjs';
import { withStore } from '#test/sessions.mjs';

import { createMcpModule } from '../index.mjs';
/** @import { Client } from '@modelcontextprotocol/sdk/client/index.js' */
/** @import { TestDaemon } from '#test/types.d.ts' */

/**
 * The orchestrator fields GET /status and get_live_status share.
 *
 * @param {any} orchestrator - The `orchestrator` of either
 * @returns {Record<string, unknown>} State, provider, model and mode
 */
export const picked = orchestrator => ({
  state: orchestrator.state,
  provider: orchestrator.provider,
  model: orchestrator.model,
  mode: orchestrator.mode,
});

/**
 * The lines of an answer that match, however a reader breaks them.
 * @param {string} text
 * @param {RegExp} pattern
 * @returns {number}
 */
export const count = (text, pattern) =>
  text.split(/[\n\r\u2028\u2029]/u).filter(line => pattern.test(line)).length;

/** Register a daemon and role clients for one MCP suite.
 * @param {(daemon: TestDaemon) => void} setDaemon - Receive the started daemon
 * @returns
 * {{ tokens: Record<'admin' | 'orchestrator' | 'agent' | 'observer' | 'operator' | 'node', string>;
 *   clients: Record<'admin' | 'orchestrator' | 'agent' | 'observer' | 'operator', Client> }}
 */
export const setupMcp = setDaemon => {
  /** @type {TestDaemon} */
  let d;
  /** @type {Record<'admin' | 'orchestrator' | 'agent' | 'observer' | 'operator' | 'node', string>} */
  const tokens = /** @type {any} */ ({});
  /** @type {Record<'admin' | 'orchestrator' | 'agent' | 'observer' | 'operator', Client>} */
  const clients = /** @type {any} */ ({});

  before(async () => {
    d = await startTestDaemon({ modules: [createMcpModule()] });
    await createProject(d.services, 'demo');
    setDaemon(d);
    for (const role of /** @type {const} */ ([
      'admin',
      'orchestrator',
      'agent',
      'observer',
      'operator',
      'node',
    ])) {
      const created = await d.services.tokens.create({ label: role, role });
      // As once its person allowed it here: the token guard would hold the
      // first sensitive action of the full-power one.
      await withStore(d, store => allowToken(store, created.id));
      tokens[role] = created.token;
    }
    for (const role of /** @type {const} */ ([
      'admin',
      'orchestrator',
      'agent',
      'observer',
      'operator',
    ])) {
      clients[role] = await connect(d.url, tokens[role]);
    }
  });

  after(async () => {
    for (const client of Object.values(clients)) {
      await client.close();
    }
    await d.stop();
  });
  return { tokens, clients };
};
