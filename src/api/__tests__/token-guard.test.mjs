import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DAY_MS, HOUR_MS, MINUTE_MS } from '#core/constants.mjs';
import { secretRef } from '#services/secrets.mjs';
import { rulesFor } from '#services/token-rules.mjs';
import { allowToken } from '#test/allow-token.mjs';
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

const SECURITY = '/api/v1/settings/security';
const ASK_DEPLOY = { gate: { extraAsk: ['make deploy'] } };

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

describe('the rules', () => {
  it('takes an address as known after a day, or once allowed', () => {
    const at = 10 * DAY_MS;
    const base = { line: 'updates', at, born: 0, allowed: false, held: false };

    assert.deepEqual(rulesFor({ ...base, firstSeen: at - HOUR_MS }), [
      'new-address',
    ]);
    assert.deepEqual(rulesFor({ ...base, firstSeen: at - DAY_MS }), []);
    assert.deepEqual(rulesFor({ ...base, firstSeen: at, allowed: true }), []);
  });

  it('refuses what it holds, says why and changes nothing', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('laptop');
    const before = await api.services.settings.get('security');
    const answer = await api.call(token, SECURITY, {
      method: 'PATCH',
      payload: ASK_DEPLOY,
    });

    assert.equal(answer.statusCode, 403, answer.body);
    assert.equal(answer.json().error.code, 'E_FORBIDDEN');
    assert.match(
      answer.json().error.message,
      /^Held by the guard: 192\.0\.2\.10 is not yet a known address of this token and this token was made less than an hour ago\. Nothing was changed\./
    );

    const saved = await api.services.settings.get('security');
    assert.deepEqual(saved, before);

    const reports = await api.reports();

    assert.deepEqual(rules(reports), [
      'new-address:commands',
      'new-token:commands',
    ]);
    assert.deepEqual([reports[0].token, reports[0].held], [token.id, true]);
    assert.deepEqual(
      [reports[0].label, reports[0].address, reports[0].client],
      ['laptop', HOME, 'lightMyRequest']
    );

    const used = await api.used(token.id);
    const { refused, sensitive, wouldHold } = used.activity;

    assert.deepEqual([refused, sensitive, wouldHold], [1, 0, 0]);
    assert.deepEqual(
      used.held.map((/** @type {any} */ hold) => [
        hold.address,
        hold.client,
        hold.line,
        hold.rules,
        hold.tried,
      ]),
      [
        [
          HOME,
          'lightMyRequest',
          'commands',
          ['new-address', 'new-token'],
          used.held[0].tried,
        ],
      ]
    );
    assert.match(used.held[0].tried, /Security/);
  });

  it('does not check a body of a request it lets through', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('laptop');

    await allowToken(api.store, token.id, HOME);

    const answer = await api.call(token, SECURITY, {
      method: 'PATCH',
      payload: ASK_DEPLOY,
    });

    assert.equal(answer.statusCode, 200, answer.body);

    const reports = await api.reports();
    assert.deepEqual(reports, []);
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

    await api.call(token, SECURITY, {
      method: 'PATCH',
      payload: ASK_DEPLOY,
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

  it('lets no token turn the confirmation gate off, allowed or not', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('laptop');

    await allowToken(api.store, token.id, HOME);
    await api.clock.advance(DAY_MS);

    const off = { gate: { enabled: false } };

    for (const [method, payload] of [
      ['PATCH', off],
      ['PUT', off],
    ]) {
      const answer = await api.call(token, SECURITY, { method, payload });

      assert.equal(answer.statusCode, 403, answer.body);
      assert.match(
        answer.json().error.message,
        /no token may turn the confirmation gate off/
      );
    }

    const patched = await api.call(token, '/api/v1/settings', {
      method: 'PATCH',
      payload: { security: off },
    });
    assert.equal(patched.statusCode, 403, patched.body);

    const saved = await api.services.settings.get('security');
    assert.equal(saved.gate.enabled, true);

    const used = await api.used(token.id);
    // Nothing allows it, so nothing lists it to be allowed.
    assert.deepEqual(used.held, []);

    const reports = await api.reports();
    assert.ok(rules(reports).includes('guard:commands'));
  });

  it('holds after many refused requests in a minute', async () => {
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

    const held = await api.call(token, BACKUP);

    assert.equal(held.statusCode, 403, held.body);
    assert.match(held.body, /too many sensitive or refused requests/);

    // Reading goes on.
    const read = await api.call(token, '/api/v1/board');
    assert.equal(read.statusCode, 200, read.body);

    const reports = await api.reports();
    assert.deepEqual(rules(reports), ['burst:backups']);

    await api.clock.advance(11 * MINUTE_MS);

    const after = await api.call(token, BACKUP);
    assert.equal(after.statusCode, 404, after.body);
  });

  it('holds a sensitive action asked over an MCP session', async () => {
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

    assert.ok(answer.isError, JSON.stringify(answer.content));
    assert.match(JSON.stringify(answer.content), /Held by the guard/);

    const saved = await api.services.settings.get('mergeQueue');
    assert.deepEqual(saved.checks, []);

    const reports = await api.reports();
    assert.deepEqual(rules(reports), [
      'new-address:commands',
      'new-token:commands',
    ]);

    const used = await api.used(id);
    const counted = used.activity;
    assert.deepEqual([counted.sensitive, counted.refused], [0, 1]);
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

/**
 * @param {any} api - The guarded API
 * @param {string} personId - Who signs in
 * @returns {Promise<(url: string, payload?: unknown) => Promise<any>>} A POST
 * from their dashboard, just confirmed with their passkey
 */
const dashboardOf = async (api, personId) => {
  const session = await testSession(api.services, {
    credentialId: `key-${personId}`,
    personId,
    userLabel: 'Laptop',
  });

  return (url, payload) =>
    api.server.app.inject({
      url,
      method: payload === undefined ? 'GET' : 'POST',
      headers: { ...session.headers, origin: 'http://localhost:80' },
      ...(payload !== undefined && { payload }),
    });
};

/**
 * @param {any} api - The guarded API
 * @returns {Promise<any[]>} What the owners were told by the guard, oldest
 * first
 */
const told = async api => {
  await api.services.tokenGuard.flush();

  const events = await api.services.eventsLog.list({ types: ['alert'] });

  return events
    .map((/** @type {any} */ event) => event.data)
    .filter((/** @type {any} */ data) => data.kind.startsWith('token.'));
};

const ofKind = (/** @type {any[]} */ alerts, /** @type {string} */ kind) =>
  alerts.filter(alert => alert.kind === kind);

const fresh = (/** @type {string} */ label, /** @type {string} */ address) =>
  `A new address used the token “${label}”: ${address}. Not you? Revoke it`;

describe('allowing what was held', () => {
  it('lets the token act from there once its person allows it', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('laptop');
    const ask = () =>
      api.call(token, SECURITY, { method: 'PATCH', payload: ASK_DEPLOY });
    const first = await ask();

    assert.equal(first.statusCode, 403);

    const owner = await dashboardOf(api, OWNER);
    const allowed = await owner(`/api/v1/tokens/${token.id}/allow`, {
      address: HOME,
    });

    assert.equal(allowed.statusCode, 204, allowed.body);

    const again = await ask();
    assert.equal(again.statusCode, 200, again.body);

    const used = await api.used(token.id);
    assert.deepEqual(used.held, []);
    assert.equal(used.sources[0].allowedBy, OWNER);

    // Only from there.
    const elsewhere = await api.call(token, BACKUP, { remoteAddress: AWAY });
    assert.equal(elsewhere.statusCode, 403, elsewhere.body);
  });

  it('takes no token, whatever it may do', async () => {
    await using api = await guarded();
    const held = await api.tokenOf('script');
    const full = await api.tokenOf('other');
    const admin = await api.services.tokens.create({
      label: 'old',
      role: 'admin',
    });

    await api.call(held, BACKUP);
    await allowToken(api.store, full.id, HOME);
    await allowToken(api.store, admin.id, HOME);

    for (const as of [held, full, admin]) {
      const answer = await api.call(as, `/api/v1/tokens/${held.id}/allow`, {
        method: 'POST',
        payload: { address: HOME },
      });

      assert.equal(answer.statusCode, 403, answer.body);
      assert.match(answer.body, /no token can/);
    }

    const still = await api.call(held, BACKUP);
    assert.equal(still.statusCode, 403, still.body);
  });

  it('lets a person allow their own token only, and a seen address only', async () => {
    await using api = await guarded();
    const { services, store, clock } = api;

    await addOwner(/** @type {any} */ ({ store, clock }), 'pe_member');
    await store.run("UPDATE people SET roles = ? WHERE id = 'pe_member'", [
      JSON.stringify(['member']),
    ]);

    const theirs = await services.tokens.createFor({
      personId: 'pe_member',
      label: 'theirs',
      permissions: [],
    });
    const owners = await api.tokenOf('owners');

    await api.call(theirs, '/api/v1/board');
    await api.call(owners, '/api/v1/board');
    await services.tokenGuard.flush();

    const member = await dashboardOf(api, 'pe_member');
    const other = await member(`/api/v1/tokens/${owners.id}/allow`, {
      address: HOME,
    });
    assert.equal(other.statusCode, 404, other.body);

    const unseen = await member(`/api/v1/tokens/${theirs.id}/allow`, {
      address: AWAY,
    });
    assert.equal(unseen.statusCode, 404, unseen.body);

    const own = await member(`/api/v1/tokens/${theirs.id}/allow`, {
      address: HOME,
    });
    assert.equal(own.statusCode, 204, own.body);
  });

  it('asks for a fresh passkey', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('script');

    await api.call(token, BACKUP);
    await api.services.tokenGuard.flush();

    const owner = await dashboardOf(api, OWNER);

    await api.clock.advance(HOUR_MS / 2);

    const answer = await owner(`/api/v1/tokens/${token.id}/allow`, {
      address: HOME,
    });

    assert.equal(answer.json().error.code, 'E_CONFIRM', answer.body);
    assert.equal(
      answer.json().error.message,
      `Let the token “script” act from ${HOME}`
    );
  });

  it('ends the hold of a burst, and holds the next one again', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('laptop');
    const refuse = async () => {
      for (let i = 0; i < 20; i += 1) {
        await api.call(token, `/api/v1/people/${OWNER}/link-code`, {
          method: 'POST',
          payload: {},
        });
      }
    };

    await allowToken(api.store, token.id, HOME);
    await refuse();

    const held = await api.call(token, BACKUP);
    assert.equal(held.statusCode, 403, held.body);

    await api.clock.advance(1000);
    await api.services.tokenGuard.allow({
      tokenId: token.id,
      address: HOME,
      by: OWNER,
    });

    const freed = await api.call(token, BACKUP);
    assert.equal(freed.statusCode, 404, freed.body);

    await api.clock.advance(2 * MINUTE_MS);
    await refuse();

    const anew = await api.call(token, BACKUP);
    assert.equal(anew.statusCode, 403, anew.body);
  });

  it('only reports an unknown address for a week after an upgrade', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('laptop');

    await api.store.run(
      "INSERT INTO token_marks (token_id, reason, at) VALUES ('', 'upgraded', ?)",
      [api.clock.now()]
    );
    await api.clock.advance(2 * HOUR_MS);

    const early = await api.call(token, BACKUP);
    assert.equal(early.statusCode, 404, early.body);

    const reports = await api.reports();
    assert.deepEqual(rules(reports), ['new-address:backups']);
    assert.equal(reports[0].held, false);

    const listed = await api.call(token, '/api/v1/tokens');
    assert.equal(listed.json().reportsUntil, Date.UTC(2026, 0, 8));

    await api.clock.advance(7 * DAY_MS);

    const late = await api.call(token, BACKUP, { remoteAddress: AWAY });
    assert.equal(late.statusCode, 403, late.body);

    const after = await api.call(token, '/api/v1/tokens');
    assert.equal(after.json().reportsUntil, undefined);
  });

  it('holds a new token also during that week', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('laptop');

    await api.store.run(
      "INSERT INTO token_marks (token_id, reason, at) VALUES ('', 'upgraded', ?)",
      [api.clock.now()]
    );

    const answer = await api.call(token, BACKUP);
    assert.equal(answer.statusCode, 403, answer.body);
    assert.match(answer.body, /less than an hour ago/);
    assert.doesNotMatch(answer.body, /not yet a known address/);
  });

  it('never holds what a node or a job does', async () => {
    await using api = await guarded();

    for (const role of /** @type {const} */ (['node', 'agent'])) {
      const token = await api.services.tokens.create({
        label: role,
        role,
        ...(role === 'agent' && { scope: 'job:j_1' }),
      });
      const answer = await api.call(token, BACKUP);

      assert.equal(answer.statusCode, 403, answer.body);
      assert.doesNotMatch(answer.body, /Held by the guard/);
    }
  });
});

describe('what the owners are told', () => {
  it('tells of one token and reason once an hour, with names escaped', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('[run](https://evil.example) **now**');
    const client = `@everyone [x](https://evil.example) ${'y'.repeat(400)}`;

    for (const remoteAddress of [HOME, AWAY, HOME]) {
      await api.call(token, BACKUP, {
        remoteAddress,
        headers: { 'user-agent': client },
      });
    }

    const alerts = await told(api);
    const holds = ofKind(alerts, 'token.guard');

    assert.equal(holds.length, 1);
    assert.equal(holds[0].level, 'error');
    assert.doesNotMatch(holds[0].alertTitle, /\]\(|\*/);
    assert.ok(holds[0].text.length < 400, holds[0].text);
    assert.doesNotMatch(holds[0].text, /\]\(/);

    await api.clock.advance(HOUR_MS);
    await api.call(token, BACKUP, { remoteAddress: AWAY });

    const since = await told(api);
    assert.equal(ofKind(since, 'token.guard').length, 2);
  });

  it('tells of a new address at once, once, also for reading', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('laptop');
    const node = await api.services.tokens.create({
      label: 'box',
      role: 'node',
    });
    const job = await api.services.tokens.create({
      label: 'job',
      role: 'agent',
      scope: 'job:j_1',
    });
    const seen = async () => {
      const alerts = await told(api);

      return ofKind(alerts, 'token.address').map(
        (/** @type {any} */ alert) => alert.alertTitle
      );
    };

    await api.call(token, '/api/v1/board');
    await api.call(job, '/api/v1/board');

    const first = await seen();
    assert.deepEqual(first, [fresh('laptop', HOME)]);

    await api.clock.advance(HOUR_MS);
    await api.call(token, '/api/v1/board');

    const same = await seen();
    assert.equal(same.length, 1);

    await api.call(token, '/api/v1/board', { remoteAddress: AWAY });
    await api.call(node, '/api/v1/board');

    const more = await seen();
    assert.deepEqual(more.slice(1).toSorted(), [
      fresh('box', HOME),
      fresh('laptop', AWAY),
    ]);
  });

  it('keeps a known address while young ones come and go', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('script');

    await api.call(token, '/api/v1/board');
    await api.services.tokenGuard.flush();
    await api.clock.advance(DAY_MS);

    for (let i = 1; i <= 40; i += 1) {
      await api.clock.advance(1000);
      await api.call(token, '/api/v1/board', { remoteAddress: `10.3.0.${i}` });
      await api.services.tokenGuard.flush();
    }

    const used = await api.used(token.id);
    const addresses = used.sources.map(
      (/** @type {any} */ source) => source.address
    );

    assert.equal(addresses.length, 20);
    assert.ok(addresses.includes(HOME));
    assert.ok(addresses.includes('10.3.0.40'));

    const still = await api.call(token, BACKUP);
    assert.equal(still.statusCode, 404, still.body);
  });

  it('keeps what was refused to be saved when saving fails', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('script');

    await api.store.run('ALTER TABLE token_holds RENAME TO token_holds_away');
    await api.call(token, BACKUP);
    await assert.rejects(api.services.tokenGuard.flush());
    await api.store.run('ALTER TABLE token_holds_away RENAME TO token_holds');

    const used = await api.used(token.id);
    assert.equal(used.held.length, 1);
    const alerts = await told(api);
    assert.equal(ofKind(alerts, 'token.guard').length, 1);
  });
});

/**
 * @param {any} api - The guarded API
 * @returns {Promise<string>} The secret of a Telegram channel it now has
 */
const withChannel = async ({ services }) => {
  const secret = await services.secrets.create({
    kind: 'generic',
    label: 'bot',
    value: '123:made-up',
  });

  await services.settings.update('messaging', {
    channels: [
      {
        id: 'tg',
        platform: 'telegram',
        secrets: { botToken: secretRef(secret.id) },
      },
    ],
  });

  return secret.id;
};

/**
 * @param {string} secret - The channel's secret
 * @returns {[string, string, unknown?][]} Each way to stop the guard from being
 * heard in chat
 */
const cuts = secret => [
  ['PATCH', '/api/v1/messaging/channels/tg', { enabled: false }],
  ['PATCH', '/api/v1/messaging/channels/tg', { dm: false }],
  [
    'PATCH',
    '/api/v1/messaging/channels/tg',
    { secrets: { botToken: '456:other' } },
  ],
  ['DELETE', '/api/v1/messaging/channels/tg'],
  ['DELETE', '/api/v1/integrations/chat:tg'],
  ['POST', '/api/v1/messaging/channels/tg/disconnect'],
  ['POST', '/api/v1/messaging/channels/tg/logout'],
  ['PATCH', '/api/v1/settings/messaging', { channels: [] }],
  ['PATCH', '/api/v1/settings', { messaging: { web: { enabled: false } } }],
  ['PUT', `/api/v1/secrets/${secret}`, { value: '456:other' }],
  ['DELETE', `/api/v1/secrets/${secret}`],
];

describe('what no token can do to the guard', () => {
  it('lets none cut the chat it tells owners in, from anywhere', async () => {
    await using api = await guarded();
    const secret = await withChannel(api);
    const token = await api.tokenOf('full');
    const before = await api.services.settings.get('messaging');

    await allowToken(api.store, token.id, HOME);

    for (const [method, url, payload] of cuts(secret)) {
      for (const remoteAddress of [HOME, AWAY]) {
        const answer = await api.call(token, url, {
          method,
          remoteAddress,
          ...(payload !== undefined && { payload }),
        });
        const what = `${method} ${url} from ${remoteAddress}`;

        assert.equal(answer.statusCode, 403, `${what}: ${answer.body}`);

        if (remoteAddress === HOME) {
          assert.match(answer.body, /the token guard tells owners there/, what);
        }
      }
    }

    const after = await api.services.settings.get('messaging');
    assert.deepEqual(after, before);
    const kept = await api.services.secrets.resolve(secretRef(secret));
    assert.equal(kept, '123:made-up');

    const renamed = await api.call(token, '/api/v1/messaging/channels/tg', {
      method: 'PATCH',
      payload: { label: 'Bot' },
    });
    assert.equal(renamed.statusCode, 200, renamed.body);
  });

  it('lets none dismiss an alert of the guard', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('full');

    await api.call(token, BACKUP, { remoteAddress: AWAY });
    await api.services.tokenGuard.flush();

    const events = await api.services.eventsLog.list({ types: ['alert'] });
    const ids = events.map((/** @type {any} */ event) => event.id);
    const open = async () => {
      const rows = await api.store.all(
        "SELECT id FROM events WHERE type = 'alert' AND alert_closed_at IS NULL"
      );

      return rows.length;
    };

    assert.equal(ids.length, 2);

    for (const remoteAddress of [HOME, AWAY]) {
      const answer = await api.call(token, '/api/v1/alerts/dismiss', {
        method: 'POST',
        remoteAddress,
        payload: { ids },
      });

      assert.equal(answer.statusCode, 403, answer.body);
      assert.match(answer.body, /no token can dismiss/);
    }

    const still = await open();
    assert.equal(still, 2);

    const owner = await dashboardOf(api, OWNER);
    const person = await owner('/api/v1/alerts/dismiss', { ids });
    assert.equal(person.statusCode, 200, person.body);

    const closed = await open();
    assert.equal(closed, 0);
  });
});

/**
 * @param {any} api - The guarded API
 * @returns {Promise<string[]>} The titles of the new address alerts
 */
const newsOf = async api => {
  const alerts = await told(api);

  return ofKind(alerts, 'token.address').map(
    (/** @type {any} */ alert) => alert.alertTitle
  );
};

describe('an address that changes', () => {
  it('tells of every new address, and of more than it names once', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('laptop');
    const from = async (/** @type {string} */ remoteAddress) => {
      await api.call(token, '/api/v1/board', { remoteAddress });
      await api.services.tokenGuard.flush();
      await api.clock.advance(MINUTE_MS);
    };

    await from(HOME);
    await from(AWAY);

    const two = await newsOf(api);
    assert.deepEqual(two, [fresh('laptop', HOME), fresh('laptop', AWAY)]);

    for (let i = 1; i <= 8; i += 1) {
      await from(`10.4.0.${i}`);
    }

    const many = await newsOf(api);
    assert.equal(many.length, 6);
    assert.match(String(many.at(-1)), /more new addresses/);

    await api.clock.advance(HOUR_MS);
    await from('10.4.1.1');

    const later = await newsOf(api);
    assert.equal(later.at(-1), fresh('laptop', '10.4.1.1'));
  });

  it('takes an IPv6 address by its /64', async () => {
    await using api = await guarded();
    const token = await api.tokenOf('script');
    const backup = (/** @type {string} */ remoteAddress) =>
      api.call(token, BACKUP, { remoteAddress });

    await api.call(token, '/api/v1/board', {
      remoteAddress: '2001:db8:1:2:aaaa:bbbb:cccc:dddd',
    });
    await api.services.tokenGuard.flush();
    await api.clock.advance(DAY_MS);

    const same = await backup('2001:DB8:1:2::7');
    assert.equal(same.statusCode, 404, same.body);

    const other = await backup('2001:db8:1:3::7');
    assert.equal(other.statusCode, 403, other.body);
    assert.match(other.body, /2001:db8:1:3::\/64/);

    await api.call(token, '/api/v1/board', { remoteAddress: '::1' });
    await api.call(token, '/api/v1/board', {
      remoteAddress: '2001:db8:9::1',
      headers: { 'x-forwarded-for': '198.51.100.7' },
    });

    const { sources } = await api.used(token.id);
    assert.deepEqual(
      sources.map((/** @type {any} */ source) => source.address).toSorted(),
      ['2001:db8:1:2::/64', '2001:db8:1:3::/64', '2001:db8:9::1', '::1']
    );
  });
});

describe('a sign-in of an MCP client', () => {
  it('is as new as the consent, not as its hourly access token', async () => {
    await using api = await guarded();
    const { services, store, clock } = api;
    const scope = 'oauth:cli_app';

    await store.run(
      "INSERT INTO token_marks (token_id, reason, at) VALUES ('', 'upgraded', ?)",
      [clock.now()]
    );

    const access = await services.tokens.createOAuth({
      clientId: 'cli_app',
      personId: OWNER,
      permissions: ['owner'],
      label: 'oauth:App (cli_app)',
      ttl: HOUR_MS,
    });
    const auth = /** @type {any} */ ({
      via: 'token',
      principal: scope,
      tokenId: access.id,
      personId: OWNER,
      actor: 'token:oauth:App (cli_app)',
      role: 'observer',
    });
    const backup = () => {
      const visit = services.tokenGuard.arrive(auth, {
        address: HOME,
        kind: 'change',
      });

      return new Promise(resolve => {
        services.tokenGuard.within(visit, () => {
          resolve(services.tokenGuard.sensitive(auth, { line: 'backups' }));
        });
      });
    };

    // Approved before the upgrade: nothing says when.
    await assert.doesNotReject(backup);

    await services.tokenGuard.signedIn(scope, OWNER);
    await assert.rejects(backup, /less than an hour ago/);

    await clock.advance(HOUR_MS);
    await assert.doesNotReject(backup);
  });
});
