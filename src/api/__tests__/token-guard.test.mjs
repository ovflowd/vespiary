import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DAY_MS, HOUR_MS } from '#core/constants.mjs';
import { rulesFor } from '#services/token-guard.mjs';
import { buildApi } from '#test/in-process-api.mjs';
import { connect } from '#test/mcp-client.mjs';
import { addOwner } from '#test/services.mjs';

import { testSession } from '../auth/__tests__/session-case.mjs';

/** @import { AddressInfo } from 'node:net' */

const OWNER = 'pe_owner';
const HOME = '192.0.2.10';
const AWAY = '203.0.113.9';

/**
 * An API with an owner, and requests as one of their tokens.
 *
 * @param {Record<string, string>} [env] - Variables for the config
 * @returns {Promise<any>} The API, with what the tests ask of it
 */
const guarded = async env => {
  const api = await buildApi({ env });
  const { server, services, store, clock } = api;

  await addOwner(/** @type {any} */ ({ store, clock }), OWNER);

  /**
   * @param {string} label - What it is for
   * @param {any[]} permissions - What it may do
   * @returns {Promise<{ id: string, token: string }>} A token of the owner
   */
  const tokenOf = (label, permissions = ['owner']) =>
    services.tokens.createFor({ personId: OWNER, label, permissions });

  /**
   * @param {{ token: string }} as - Whose request
   * @param {string} url - Where
   * @param {Record<string, any>} [options] - What else the request has
   * @returns {Promise<any>} The response
   */
  const call = async ({ token }, url, options = {}) => {
    const { headers, ...rest } = options;

    return server.app.inject({
      url,
      remoteAddress: HOME,
      ...rest,
      headers: { authorization: `Bearer ${token}`, ...headers },
    });
  };

  /**
   * @param {{ token: string }} as - Whose call
   * @param {string} name - The tool
   * @param {Record<string, unknown>} args - What it is given
   * @param {{ batch?: boolean, remoteAddress?: string }} [how] - In a batch,
   * and from where
   * @returns {Promise<any>} The response to one stateless MCP call
   */
  const tool = (as, name, args, { batch, ...rest } = {}) => {
    const message = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    };

    return call(as, '/mcp', {
      ...rest,
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream' },
      payload: batch ? [message] : message,
    });
  };

  /**
   * @param {string} id - A token
   * @returns {Promise<any>} What is saved of it
   */
  const used = async id => {
    await services.tokenGuard.flush();

    const all = await services.tokenGuard.usedFrom();

    return all.get(id);
  };

  /** @returns {Promise<any[]>} What the rules reported, oldest first */
  const reports = async () => {
    await services.tokenGuard.flush();

    const rows = await store.all(
      "SELECT target, data FROM audit WHERE action = 'token.guard' ORDER BY publication, at"
    );

    return rows.map(row => ({ token: row.target, ...JSON.parse(row.data) }));
  };

  return {
    ...api,
    tokenOf,
    call,
    tool,
    used,
    reports,
    [Symbol.asyncDispose]: () => api[Symbol.asyncDispose](),
  };
};

/**
 * @param {any[]} reports - What was reported
 * @returns {string[]} Their rules and lines
 */
const rules = reports => reports.map(({ rule, line }) => `${rule}:${line}`);

/**
 * On the list of sensitive actions, for a full-power token too. There is no
 * such backup: the guard hears of what is tried.
 */
const BACKUP = '/api/v1/backups/none/file';

describe('where a token is used from', () => {
  it('saves nothing until the flush, then one row per address', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('laptop');

    for (const agent of ['curl/8', 'curl/9']) {
      await api.call(token, '/api/v1/board', {
        headers: { 'user-agent': agent },
      });
    }

    await api.call(token, '/api/v1/board', { remoteAddress: AWAY });
    const before = await api.store.all('SELECT * FROM token_sources');
    assert.deepEqual(before, []);

    const { sources, activity } = await api.used(token.id);

    assert.deepEqual(
      sources.map((/** @type {any} */ source) => [
        source.address,
        source.client,
        source.count,
      ]),
      [
        [HOME, 'curl/9', 2],
        [AWAY, 'lightMyRequest', 1],
      ]
    );
    assert.equal(activity.read, 3);
  });

  it('counts a change and a refused request apart', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('reader', []);
    const refused = await api.call(token, '/api/v1/settings/security', {
      method: 'PATCH',
      payload: {},
    });

    assert.equal(refused.statusCode, 403);
    await api.call(token, '/api/v1/board');

    const used = await api.used(token.id);
    const counted = used.activity;

    assert.deepEqual(
      [counted.read, counted.change, counted.refused],
      [1, 0, 1]
    );
  });

  it('notes nothing of a token that is not one', async () => {
    await using api = await guarded();

    await api.call(
      { token: 'vsp_t_0_aaaaaaaaaaaaaaaaaaaaaaaa' },
      '/api/v1/board'
    );
    await api.services.tokenGuard.flush();

    const rows = await api.store.all('SELECT * FROM token_sources');
    assert.deepEqual(rows, []);
  });

  it('takes no address from a header of a direct caller', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('laptop');

    await api.call(token, '/api/v1/board', {
      headers: { 'x-forwarded-for': AWAY },
    });

    const used = await api.used(token.id);

    assert.deepEqual(
      [used.sources[0].address, used.sources[0].relayed],
      [HOME, true]
    );
  });

  it('takes the address a trusted proxy forwards, and only its own', async () => {
    await using api = await guarded({ VESPIARY_TRUST_PROXY: '10.0.0.1' });
    const token = await api.tokenOf('laptop');

    await api.call(token, '/api/v1/board', {
      remoteAddress: '10.0.0.1',
      // The first entry is the caller's own claim.
      headers: { 'x-forwarded-for': `198.51.100.1, ${AWAY}` },
    });

    const used = await api.used(token.id);

    assert.deepEqual(
      [used.sources[0].address, used.sources[0].relayed],
      [AWAY, undefined]
    );
  });

  it('keeps a client name short, visible and without secrets', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('laptop');
    const name = `evil\u202E\u200B <script> ${token.token} ${'x'.repeat(500)}`;

    await api.call(token, '/api/v1/board', {
      headers: { 'user-agent': Buffer.from(name).toString('latin1') },
    });

    const used = await api.used(token.id);
    const client = used.sources[0].client;

    assert.ok(client.length <= 100, client);
    assert.doesNotMatch(client, /[\p{C}]/u);
    assert.ok(!client.includes(token.token));
  });

  it('keeps 20 addresses, and every one a person allowed', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('laptop');

    await api.call(token, '/api/v1/board', { remoteAddress: AWAY });
    await api.services.tokenGuard.flush();
    await api.store.run("UPDATE token_sources SET allowed_by = 'pe_owner'");

    for (let i = 1; i <= 30; i += 1) {
      await api.clock.advance(1000);
      await api.call(token, '/api/v1/board', { remoteAddress: `10.1.0.${i}` });

      // Both what waits and what is saved are bounded.
      if (i % 12 === 0) {
        await api.services.tokenGuard.flush();
      }
    }

    const used = await api.used(token.id);
    const addresses = used.sources.map(
      (/** @type {any} */ source) => source.address
    );

    assert.equal(addresses.length, 21);
    assert.ok(addresses.includes(AWAY));
    assert.ok(addresses.includes('10.1.0.30'));
    assert.ok(!addresses.includes('10.1.0.10'));
  });

  it('lists it with the tokens', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('laptop');

    await api.call(token, '/api/v1/board');
    await api.services.tokenGuard.flush();

    const answer = await api.call(token, '/api/v1/tokens');
    const [listed] = answer.json().tokens;

    assert.equal(listed.used.sources[0].address, HOME);
    assert.equal(listed.used.activity.read, 1);
  });

  it('forgets counts after 30 days, and addresses of gone tokens', async () => {
    await using api = await guarded();
    const kept = await api.tokenOf('kept');
    const gone = await api.tokenOf('gone');

    await api.call(kept, '/api/v1/board');
    await api.call(gone, '/api/v1/board');
    await api.services.tokenGuard.flush();
    await api.store.run('DELETE FROM api_tokens WHERE id = ?', [gone.id]);
    await api.services.tokenGuard.prune();

    const early = await api.store.all('SELECT * FROM token_sources');
    assert.equal(early.length, 2);

    await api.clock.advance(31 * DAY_MS);
    await api.services.tokenGuard.prune();

    const sources = await api.store.all('SELECT token_id FROM token_sources');
    const activity = await api.store.all('SELECT * FROM token_activity');

    assert.deepEqual(
      sources.map((/** @type {any} */ row) => row.token_id),
      [kept.id]
    );
    assert.deepEqual(activity, []);
  });
});

describe('the rules, which only report', () => {
  it('takes an address as known after a day, or once allowed', () => {
    const at = 10 * DAY_MS;
    const base = { line: 'updates', at, born: 0, allowed: false, held: false };

    assert.deepEqual(rulesFor({ ...base, firstSeen: at - HOUR_MS }), [
      'new-address',
    ]);
    assert.deepEqual(rulesFor({ ...base, firstSeen: at - DAY_MS }), []);
    assert.deepEqual(rulesFor({ ...base, firstSeen: at, allowed: true }), []);
  });

  it('lets the action through and says what it would have held', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('laptop');
    const answer = await api.call(token, '/api/v1/settings/security', {
      method: 'PATCH',
      payload: { gate: { extraAsk: ['make deploy'] } },
    });

    assert.equal(answer.statusCode, 200, answer.body);

    const saved = await api.services.settings.get('security');
    assert.deepEqual(saved.gate.extraAsk, ['make deploy']);

    const reports = await api.reports();

    assert.deepEqual(rules(reports), [
      'new-address:commands',
      'new-token:commands',
    ]);
    assert.deepEqual([reports[0].token, reports[0].held], [token.id, false]);
    assert.deepEqual(
      [reports[0].label, reports[0].address, reports[0].client],
      ['laptop', HOME, 'lightMyRequest']
    );

    const used = await api.used(token.id);
    const counted = used.activity;
    assert.deepEqual([counted.sensitive, counted.wouldHold], [1, 1]);
  });

  it('reports a rule, a line and an address once an hour', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('laptop');
    const told = async () => {
      const reports = await api.reports();

      return reports
        .map((/** @type {any} */ item) => `${item.rule} ${item.address}`)
        .toSorted();
    };

    for (const remoteAddress of [HOME, AWAY, HOME]) {
      await api.call(token, BACKUP, { remoteAddress });
    }

    const first = await told();
    assert.deepEqual(first, [
      `new-address ${HOME}`,
      `new-address ${AWAY}`,
      `new-token ${HOME}`,
      `new-token ${AWAY}`,
    ]);

    await api.call(token, '/api/v1/settings/security', {
      method: 'PATCH',
      payload: { gate: { extraAsk: ['make deploy'] } },
    });

    // Another line under the same rule is another thing it would hold.
    const reports = await api.reports();
    assert.ok(rules(reports).includes('new-address:commands'));

    await api.clock.advance(HOUR_MS);
    await api.call(token, BACKUP);

    const later = await api.reports();
    assert.equal(later.length, reports.length + 1);
  });

  it('reports no more than 20 things of a token in an hour', async () => {
    await using api = await guarded();
    const noisy = await api.tokenOf('noisy');
    const other = await api.tokenOf('other');

    for (let i = 1; i <= 30; i += 1) {
      await api.call(noisy, BACKUP, { remoteAddress: `10.2.0.${i}` });
    }

    await api.call(other, BACKUP);

    const reports = await api.reports();
    const of = (/** @type {string} */ id) =>
      reports.filter((/** @type {any} */ item) => item.token === id).length;

    assert.deepEqual([of(noisy.id), of(other.id)], [20, 2]);
  });

  it('is quiet about an older token at an address it has used', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('laptop');

    await api.call(token, '/api/v1/board');
    await api.services.tokenGuard.flush();
    await api.clock.advance(DAY_MS);
    await api.call(token, BACKUP);

    const quiet = await api.reports();
    assert.deepEqual(quiet, []);

    await api.call(token, BACKUP, { remoteAddress: AWAY });

    const reports = await api.reports();
    assert.deepEqual(rules(reports), ['new-address:backups']);
  });

  it('would refuse turning the confirmation gate off', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('laptop');
    const answer = await api.call(token, '/api/v1/settings/security', {
      method: 'PATCH',
      payload: { gate: { enabled: false } },
    });

    assert.equal(answer.statusCode, 200, answer.body);

    const reports = await api.reports();

    assert.ok(
      rules(reports).includes('guard:commands'),
      JSON.stringify(rules(reports))
    );
  });

  it('would hold after many refused requests in a minute', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('laptop');

    await api.call(token, '/api/v1/board');
    await api.services.tokenGuard.flush();
    await api.clock.advance(DAY_MS);

    for (let i = 0; i < 20; i += 1) {
      // Codes that link a chat account are for a person, never a token.
      await api.call(token, `/api/v1/people/${OWNER}/link-code`, {
        method: 'POST',
        payload: {},
      });
    }

    await api.call(token, BACKUP);

    const reports = await api.reports();
    assert.deepEqual(rules(reports), ['burst:backups']);
  });

  it('sees a sensitive action asked over an MCP session', async () => {
    await using api = await guarded();
    const { id, token } = await api.tokenOf('agent');

    await api.server.app.listen({ host: '127.0.0.1', port: 0 });

    const address = /** @type {AddressInfo} */ (
      api.server.app.server.address()
    );
    // A session is opened once, and what it does comes in later requests.
    const client = await connect(`http://127.0.0.1:${address.port}`, token, {
      elicit: () => ({ action: 'accept', content: { confirm: true } }),
    });

    await client.callTool({ name: 'jobs_list', arguments: {} });
    const answer = await client.callTool({
      name: 'merge_queue_settings',
      arguments: { patch: { checks: [['npm', 'test']] } },
    });
    await client.close();

    assert.ok(!answer.isError, JSON.stringify(answer.content));

    const reports = await api.reports();
    assert.deepEqual(rules(reports), [
      'new-address:commands',
      'new-token:commands',
    ]);

    const used = await api.used(id);
    const counted = used.activity;
    assert.deepEqual([counted.sensitive, counted.refused], [1, 0]);
    assert.ok(counted.read >= 1, JSON.stringify(counted));
  });

  it('counts an MCP call of a tool the caller may not use as refused', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('reader', []);
    const withheld = await api.tool(token, 'queue_cancel', { id: 'j_none' });

    assert.match(withheld.body, /not found/);
    // A batch asks for several at once.
    await api.tool(token, 'queue_clear', {}, { batch: true });

    const used = await api.used(token.id);
    const { read, change, refused } = used.activity;

    assert.deepEqual([read, change, refused], [0, 0, 2]);
  });

  it('counts an MCP call a tool refused itself', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('reader', []);
    const answer = await api.tool(token, 'review_context', {});

    assert.match(answer.body, /E_FORBIDDEN/);

    const used = await api.used(token.id);
    const { read, refused } = used.activity;

    assert.deepEqual([read, refused], [0, 1]);
  });

  it('counts an MCP call that found nothing as a read', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('reader', []);

    await api.tool(token, 'jobs_list', { project: 'none' });
    await api.tool(token, 'no_such_tool', {});

    const used = await api.used(token.id);
    const { read, refused } = used.activity;

    assert.deepEqual([read, refused], [2, 0]);
  });
});

describe('a client that more than one person signed in', () => {
  it('tells each of them only of their own use', async () => {
    await using api = await guarded();
    const { services, store, clock } = api;
    const other = 'pe_other';

    await addOwner(/** @type {any} */ ({ store, clock }), other);

    /**
     * @param {string} personId - Who signed the client in
     * @returns {Promise<{ id: string, token: string }>} Its access token
     */
    const personal = personId =>
      services.tokens.createOAuth({
        clientId: 'cli_shared',
        personId,
        permissions: [],
        label: 'oauth:App (cli_shared)',
        ttl: HOUR_MS,
      });
    /**
     * @param {string} ownerId - Who approved the grant
     * @returns {Promise<{ id: string, token: string }>} Its access token, as
     * a grant with a role gets one
     */
    const ofRole = ownerId =>
      services.tokens.create({
        ownerId,
        label: 'oauth:Old (cli_old)',
        role: 'observer',
        scope: 'oauth:cli_old',
        ttl: HOUR_MS,
      });
    const mine = await personal(OWNER);
    const theirs = await personal(other);
    const oldMine = await ofRole(OWNER);
    const oldTheirs = await ofRole(other);
    const signedIn = [
      { as: mine, from: HOME },
      { as: theirs, from: AWAY },
      { as: oldMine, from: '198.51.100.1' },
      { as: oldTheirs, from: '198.51.100.2' },
    ];

    for (const { as, from } of signedIn) {
      await api.tool(as, 'jobs_list', {}, { remoteAddress: from });
    }

    await services.tokenGuard.flush();
    // The next hour's token of the same sign-in goes on from the first.
    const renewed = await personal(other);
    const { headers } = await testSession(services, {
      credentialId: 'key-other',
      personId: other,
      userLabel: 'Laptop',
    });
    const answer = await api.server.app.inject({
      url: '/api/v1/tokens',
      headers,
    });
    const listed = new Map(
      answer.json().tokens.map((/** @type {any} */ item) => [item.id, item])
    );

    /**
     * @param {{ id: string }} token - A listed token
     * @returns {string[]} The addresses shown for it
     */
    const shown = ({ id }) =>
      listed
        .get(id)
        ?.used.sources.map((/** @type {any} */ source) => source.address);

    assert.deepEqual(
      [shown(mine), shown(theirs), shown(renewed)],
      [[HOME], [AWAY], [AWAY]]
    );
    assert.deepEqual(
      [shown(oldMine), shown(oldTheirs)],
      [['198.51.100.1'], ['198.51.100.2']]
    );
    assert.equal(listed.get(theirs.id).used.activity.read, 1);
  });
});
