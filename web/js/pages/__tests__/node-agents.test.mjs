import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/integrations/agents' },
  addEventListener() {},
  history: { replaceState() {} },
});
const { agentRows, nodeAgent } = await import('../accounts/node-agents.mjs');

const ACCOUNTS = [{ id: 'ac_1', provider: 'codex' }];

/**
 * @param {Record<string, unknown>} [stats] - What it reports
 * @returns {Record<string, unknown>} A Linux satellite
 */
const satellite = stats => ({
  id: 'n_box',
  name: 'box',
  role: 'satellite',
  platform: 'linux',
  capabilities: ['agents'],
  stats,
});

/**
 * @param {Record<string, unknown>} node - A node
 * @param {string[]} [done] - The sign-ins that just worked
 * @returns {Record<string, { signedIn: boolean | undefined, signsIn: boolean }>}
 * Its rows by provider
 */
const rowsOf = (node, done = []) =>
  Object.fromEntries(
    agentRows(node, { accounts: ACCOUNTS, done, blocked: false }).map(row => [
      row.id,
      { signedIn: row.signedIn, signsIn: row.signsIn },
    ])
  );

describe('a satellite’s agent CLIs', () => {
  it('takes only booleans and the version from a report', () => {
    const entry = {
      id: 'codex',
      enabled: 'no',
      command: 'rm -rf /',
      detected: {
        installed: true,
        version: 'v'.repeat(90),
        authenticated: 'yes',
        detail: 'a path',
      },
      login: { needed: 0 },
    };

    assert.deepEqual(nodeAgent(satellite({ agents: [null, entry] }), 'codex'), {
      id: 'codex',
      enabled: true,
      detected: {
        installed: true,
        version: 'v'.repeat(40),
        authenticated: undefined,
      },
      login: { needed: true },
    });
    assert.equal(nodeAgent(satellite({ agents: {} }), 'codex'), null);
  });

  it('offers a sign-in where the CLI is there and can be guided', () => {
    const agents = ['claude', 'codex', 'opencode'].map(id => ({
      id,
      detected: { installed: id !== 'claude', authenticated: false },
    }));
    const rows = rowsOf(satellite({ agents }), ['n_box:codex']);

    assert.deepEqual(rows.claude, { signedIn: undefined, signsIn: false });
    assert.deepEqual(rows.codex, { signedIn: true, signsIn: true });
    assert.deepEqual(rows.opencode, { signedIn: false, signsIn: false });
  });

  it('reads an older node’s logins from its accounts', () => {
    const logins = [{ id: 'ac_1', signedIn: true }];
    const rows = rowsOf(satellite({ logins }));

    assert.deepEqual(rows.codex, { signedIn: true, signsIn: true });
    assert.deepEqual(rows.claude, { signedIn: undefined, signsIn: true });
  });
});
