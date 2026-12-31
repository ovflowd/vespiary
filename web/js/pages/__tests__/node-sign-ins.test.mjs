import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { loginFlowsFor } from '#providers/login-cli.mjs';
import { LOGIN_OPS } from '#providers/login-protocol.mjs';
import { listProviders } from '#providers/registry.mjs';

import { signsInOnNodes } from '../../lib/login.mjs';

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/integrations/agents/ac_1' },
  addEventListener() {},
  history: { replaceState() {} },
});
const { nodeLogins } = await import('../accounts/node-sign-ins.mjs');

const ACCOUNT = { id: 'ac_1', provider: 'codex', authKind: 'cli_login' };

/**
 * A satellite this dashboard can sign an account in on.
 *
 * @param {string} name - Its name
 * @param {Record<string, unknown>} [fields] - What differs
 * @returns {{ id: string; name: string; role: string; version: string; platform: string; capabilities: string[]; tunnel: { connected: boolean; ops: readonly ["account.login"]; }; }} The satellite's row.
 */
const satellite = (name, fields) => ({
  id: `n_${name}`,
  name,
  role: 'satellite',
  version: '0.4.0',
  platform: 'linux',
  capabilities: ['agents'],
  tunnel: { connected: true, ops: LOGIN_OPS },
  ...fields,
});

const LAPTOP = {
  id: 'n_laptop',
  name: 'laptop',
  role: 'primary',
  platform: 'linux',
  capabilities: ['agents'],
};

/**
 * What the page says of some nodes, by name.
 *
 * @param {any[]} nodes - The nodes beside this one
 * @param {string[]} [done] - Those just signed in on
 * @returns {Record<string, { text: string | null, blocked: boolean, signedIn?: boolean }>}
 * The lines
 */
const linesOf = (nodes, done) => {
  const lines = nodeLogins(
    { nodeId: 'n_laptop', nodes: [LAPTOP, ...nodes] },
    ACCOUNT,
    done
  );

  return Object.fromEntries(
    lines.map(({ node, ...line }) => [node.name, line])
  );
};

describe("an account's sign-ins on other nodes", () => {
  it('lists the other nodes that run jobs of its provider', () => {
    assert.deepEqual(linesOf([]), {});
    assert.deepEqual(
      Object.keys(
        linesOf([
          satellite('gpu-box'),
          satellite('mac', { platform: 'darwin' }),
          satellite('files', { capabilities: ['files'] }),
          satellite('old', { platform: null, capabilities: undefined }),
        ])
      ),
      ['gpu-box', 'old']
    );
  });

  it('has nothing to list before the nodes are known', () => {
    assert.deepEqual(nodeLogins(undefined, ACCOUNT), []);
  });

  it('says nothing of a login its node does not report', () => {
    for (const stats of [{}, { logins: {} }, { logins: 'ac_1' }]) {
      assert.deepEqual(linesOf([satellite('gpu-box', { stats })]), {
        'gpu-box': { text: null, blocked: false },
      });
    }
  });

  it('says whether a node that reports its logins is signed in', () => {
    const login = { id: 'ac_1', signedIn: true };
    assert.deepEqual(
      linesOf([
        satellite('in', { stats: { logins: [login] } }),
        satellite('out', {
          stats: { logins: [{ ...login, signedIn: false }] },
        }),
        satellite('never', {
          stats: { logins: [null, { ...login, id: 'ac_2' }] },
        }),
      ]),
      {
        in: { text: 'Signed in', blocked: false, signedIn: true },
        out: { text: 'Not signed in', blocked: false, signedIn: false },
        never: {
          text: 'Not signed in from here',
          blocked: false,
          signedIn: false,
        },
      }
    );
  });

  it('passes on what a node says is wrong with the login', () => {
    const login = { id: 'ac_1', signedIn: true };
    const lines = linesOf([
      satellite('off', {
        stats: { logins: [{ ...login, problem: 'somebody disabled it' }] },
      }),
      satellite('unread', {
        stats: { logins: [{ ...login, signedIn: false, problem: 'EACCES' }] },
      }),
      satellite('odd', { stats: { logins: [{ ...login, problem: {} }] } }),
    ]);
    assert.equal(lines.off.text, 'Signed in. off says: somebody disabled it');
    assert.equal(lines.unread.text, 'unread says: EACCES');
    assert.equal(lines.odd.text, 'Signed in');
  });

  it('counts a sign-in its node has not reported yet', () => {
    const nodes = [
      satellite('silent'),
      satellite('early', { stats: { logins: [] } }),
      satellite('other', { stats: { logins: [] } }),
    ];
    const lines = linesOf(nodes, ['n_silent', 'n_early']);
    assert.equal(lines.silent.text, 'Signed in');
    assert.equal(lines.early.text, 'Signed in');
    assert.equal(lines.other.text, 'Not signed in from here');
  });

  it('says why a node cannot be signed in on from here', () => {
    const stats = { logins: [{ id: 'ac_1', signedIn: true }] };
    const lines = linesOf([
      satellite('away', { stats, tunnel: { connected: false, ops: null } }),
      satellite('old', {
        version: '0.3.0',
        tunnel: { connected: true, ops: ['janitor.run'] },
      }),
      satellite('member', { role: 'member', tunnel: undefined }),
      satellite('elsewhere', { tunnel: undefined }),
      satellite('polls', {
        tunnel: { connected: false, version: null, ops: null },
      }),
    ]);
    assert.ok(Object.values(lines).every(line => line.blocked));
    assert.match(lines.away.text ?? '', /tunnel to this node is down/);
    assert.match(lines.old.text ?? '', /0\.3\.0, too old for sign-ins/);
    assert.match(lines.member.text ?? '', /Open its own dashboard/);
    assert.match(lines.elsewhere.text ?? '', /Open the primary's dashboard/);
    assert.match(lines.polls.text ?? '', /can't be reached from here/);
  });

  it('offers nodes only the accounts the server signs in there', () => {
    for (const { id, login } of listProviders()) {
      const account = /** @type {any} */ ({
        provider: id,
        authKind: 'cli_login',
      });
      const flows = login ? loginFlowsFor(account) : [];
      assert.equal(
        Boolean(login) && signsInOnNodes(account),
        flows.length > 0,
        id
      );
      for (const authKind of ['api_key', 'oauth_token']) {
        assert.equal(signsInOnNodes({ provider: id, authKind }), false);
      }
    }
  });
});
