import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/integrations/agents' },
  addEventListener() {},
  history: { replaceState() {} },
});
const { agentRows, byAttention, nodeAgent, nodeSummary, otherNodes } =
  await import('../accounts/node-agent-report.mjs');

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

/**
 * @param {Record<string, unknown>} node - A node
 * @returns {ReturnType<typeof nodeSummary>} What its closed row says
 */
const summaryOf = node =>
  nodeSummary(
    node,
    agentRows(node, { accounts: ACCOUNTS, done: [], blocked: false })
  );

/**
 * @param {boolean | undefined} authenticated - What the CLI says
 * @param {boolean} [needed] - Whether a missing login matters
 * @returns {Record<string, unknown>} A satellite with Codex installed
 */
const withCodex = (authenticated, needed = true) =>
  satellite({
    agents: [
      {
        id: 'codex',
        detected: { installed: true, authenticated },
        login: { needed },
      },
    ],
  });

/**
 * @param {string} name - A node
 * @param {Record<string, unknown>} state - What differs from one that is fine
 * @returns {any} A row of the list
 */
const entry = (name, state) => ({
  node: { name },
  summary: { offline: false, reported: true, needed: 0, text: '', ...state },
});

/**
 * @param {any[]} list - Nodes
 * @returns {string[]} Their ids
 */
const ids = list => list.map(node => node.id);

describe('a satellite’s closed row', () => {
  it('counts only the sign-ins that are needed', () => {
    assert.equal(summaryOf(withCodex(false)).needed, 1);
    assert.equal(summaryOf(withCodex(false, false)).text, 'No sign-in needed');
    assert.equal(summaryOf(withCodex(true)).text, 'All signed in');
    assert.equal(summaryOf(withCodex(undefined)).text, '1 sign-in unknown');
    assert.equal(
      summaryOf(satellite({ agents: [{ id: 'codex' }] })).text,
      'No CLIs to sign in'
    );
  });

  it('is not left unsure by OpenCode, which never says', () => {
    const agents = ['codex', 'opencode'].map(id => ({
      id,
      detected: {
        installed: true,
        authenticated: id === 'codex' ? true : undefined,
      },
      login: { needed: true },
    }));

    assert.equal(summaryOf(satellite({ agents })).text, 'All signed in');
    assert.equal(
      summaryOf(satellite({ agents: agents.slice(1) })).text,
      'No CLIs to sign in'
    );
  });

  it('says when a node is down or has not reported', () => {
    const down = { connected: false, version: '0.3.0' };

    assert.equal(summaryOf(satellite({})).reported, false);
    assert.equal(summaryOf({ ...satellite({}), tunnel: down }).offline, true);
    assert.equal(
      summaryOf({ ...satellite({}), health: 'stale' }).offline,
      true
    );
    // Never connected: it may poll over HTTPS on purpose.
    assert.equal(
      summaryOf({ ...satellite({}), tunnel: { ...down, version: null } })
        .offline,
      false
    );
  });

  it('lists what needs attention first', () => {
    const listed = [
      entry('b-10', {}),
      entry('b-2', {}),
      entry('silent', { reported: false }),
      entry('down', { offline: true, needed: 1 }),
      entry('waiting', { needed: 1 }),
    ].toSorted(byAttention);

    assert.deepEqual(
      listed.map(item => item.node.name),
      ['waiting', 'down', 'silent', 'b-2', 'b-10']
    );
  });
});

describe('the other nodes', () => {
  const nodes = [
    { id: 'n_lead', leader: true, role: 'member', platform: 'linux' },
    { id: 'n_peer', leader: false, role: 'member', platform: 'linux' },
    { id: 'n_box', leader: false, role: 'satellite', platform: 'linux' },
    { id: 'n_mac', leader: false, role: 'satellite', platform: 'darwin' },
  ];

  it('are listed by the leader alone', () => {
    const led = otherNodes({ nodeId: 'n_lead', nodes });

    assert.deepEqual(ids(led.satellites), ['n_box']);
    assert.deepEqual(ids(led.members), ['n_peer']);
    for (const nodeId of ['n_peer', 'n_box', 'n_gone']) {
      assert.deepEqual(otherNodes({ nodeId, nodes }), {
        satellites: [],
        members: [],
      });
    }

    assert.deepEqual(otherNodes(undefined), { satellites: [], members: [] });
  });
});
