import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { HEARTBEAT_MS } from '#cluster/constants.mjs';
import { createNodeOps } from '#cluster/node-ops.mjs';
import { createRemoteQueueClient } from '#cluster/remote-queue.mjs';
import { createSatelliteAgent } from '#cluster/satellite.mjs';
import { createTunnelClient } from '#cluster/tunnel/client.mjs';
import {
  conflict,
  notFound,
  unauthenticated,
  unavailable,
} from '#core/errors.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { createLogger } from '#core/logger.mjs';
import { VERSION } from '#core/version.mjs';
import { createExecutorModule } from '#executor/index.mjs';
import { expectJson } from '#test/daemon.mjs';
import { createSourceRepo } from '#test/executor.mjs';
import {
  joinSatellite,
  loginAccount,
  LOGIN_SECRET,
  startPrimary,
} from '#test/node-pair.mjs';
import { waitUntil } from '#test/wait.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import { accountHome } from '../accounts.mjs';
import { LOGIN_RETAIN_MS, LOGIN_TIMEOUT_MS } from '../constants.mjs';

/** @import { TunnelClient, TunnelHub } from '#cluster/types.d.ts' */
/** @import { Account } from '#services/types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { TestContext } from 'node:test' */

const FINAL = ['done', 'failed', 'expired', 'cancelled'];

/** @type {TestDaemon} */
let primary;
/** @type {TunnelHub} */
let hub;
/** @type {TestDaemon} */
let node;
/** @type {string} */
let nodeId;
/** @type {TunnelClient} */
let tunnel;
/** @type {any[]} */
const answers = [];

before(async () => {
  ({ primary, hub } = await startPrimary());
  ({ node, nodeId, tunnel } = await joinSatellite(
    { primary, hub },
    { name: 'gpu-box' }
  ));
  // Everything the node says to its primary about sign-ins.
  const { call } = hub;
  hub.call = async (id, op, params, options) => {
    const answer = await call(id, op, params, options);
    answers.push(answer);

    return answer;
  };
});

after(async () => {
  await node?.stop();
  await primary?.stop();
});

let counter = 0;

/**
 * A login account on the primary with a label of its own.
 *
 * @param {'claude' | 'codex'} provider - The provider
 * @param {{ weight?: number }} [fields] - Its weight
 * @returns {Promise<Account>} The account
 */
const newAccount = (provider, fields = {}) => {
  counter += 1;

  return loginAccount(primary, provider, {
    label: `team-${counter}`,
    ...fields,
  });
};

/**
 * Calls the primary's API over its socket.
 *
 * @param {string} method - The method
 * @param {string} path - The path below /api/v1
 * @param {unknown} [body] - The body
 * @returns {Promise<Response>} The answer
 */
const api = (method, path, body) =>
  primary.adminFetch(`/api/v1${path}`, { method, body });

/**
 * Starts signing an account in on a node.
 *
 * @param {string} accountId - The account
 * @param {Record<string, unknown>} [body] - The node and method
 * @returns {Promise<any>} The new sign-in
 */
const startOn = async (accountId, body = { node: 'gpu-box' }) => {
  const response = await api('POST', `/accounts/${accountId}/login`, body);

  return expectJson(response, 201);
};

/**
 * Reads a sign-in once.
 *
 * @param {string} id - The sign-in
 * @returns {Promise<any>} Its state
 */
const read = async id => {
  const response = await api('GET', `/login-sessions/${id}`);

  return expectJson(response, 200);
};

/**
 * Follows a sign-in to one of the states.
 *
 * @param {string} id - The sign-in
 * @param {string[]} states - The states
 * @returns {Promise<any>} The sign-in then
 */
const until = async (id, states) => {
  /** @type {any} */
  let session;
  await waitUntil(
    async () => {
      session = await read(id);

      return states.includes(session.state);
    },
    { what: `sign-in ${states.join(' or ')}`, intervalMs: 50 }
  );

  return session;
};

/**
 * What the node keeps of an account the primary asked it to sign in.
 *
 * @param {string} id - The account
 * @returns {Promise<{ rows: Account[], noted: unknown, folder: boolean }>}
 * Its row, the note that it came from the primary, and its folder
 */
const kept = async id => {
  const accounts = await node.services.accounts.list();
  const noted = await node.services.kv.get('primary-accounts', id);
  const folder = await pathExists(accountHome(node.home, id));

  return { rows: accounts.filter(account => account.id === id), noted, folder };
};

/**
 * Approves a device sign-in on the node, as the person in the browser does.
 *
 * @param {string} id - The account
 * @returns {Promise<void>}
 */
const approve = id =>
  writeFile(join(accountHome(node.home, id), 'approved'), '');

/**
 * Signs an account in on the node by its device flow.
 *
 * @param {string} id - The account
 * @returns {Promise<any>} The finished sign-in
 */
const signIn = async id => {
  const started = await startOn(id);
  await until(started.id, ['waiting_for_user']);
  await approve(id);

  return until(started.id, FINAL);
};

/**
 * A node the test plays itself, answering `account.login` as it likes.
 *
 * @param {TestContext} t - The test
 * @param {string} name - Its id and name
 * @param {((params: any) => any) | null} login - Its answers, null for a node
 * from before the op
 * @returns {Promise<void>}
 */
const fakeNode = async (t, name, login) => {
  const { token } = await primary.services.tokens.create({
    label: name,
    role: 'node',
  });
  const options = { primaryUrl: primary.url, token };
  await createRemoteQueueClient(options).join({
    nodeId: name,
    name,
    labels: [],
    capacity: 1,
    version: VERSION,
  });
  const client = createTunnelClient(options);
  t.after(() => client.stop());
  client.start({
    nodeId: name,
    log: createLogger({ level: 'silent' }),
    announce: () => login !== null,
    retryMinMs: 20,
    handlers: {
      health: async () => ({}),
      status: async () => ({}),
      logs: async () => ({}),
      ...(login && {
        'account.login': async (/** @type {any} */ params) => login(params),
      }),
    },
  });
  await waitUntil(() => hub.connected(name), { what: `the tunnel of ${name}` });
};

describe('signing in on a node', () => {
  it('shows the link and code of the node, then its pinned job may run there', async () => {
    // Weight 0 keeps an account for the jobs pinned to it.
    const account = await newAccount('codex', { weight: 0 });
    const started = await startOn(account.id);
    assert.deepEqual(started.node, { id: nodeId, name: 'gpu-box' });
    assert.equal(started.accountId, account.id);
    assert.equal(started.method, 'device');

    const waiting = await until(started.id, ['waiting_for_user']);
    assert.equal(waiting.url, 'https://auth.openai.com/codex/device');
    assert.equal(waiting.userCode, 'ABCD-12345');
    const drawn = await api('GET', `/login-sessions/${started.id}/qr`);
    const qr = await expectJson(drawn, 200);
    assert.equal(qr.url, waiting.url);
    const early = await kept(account.id);
    assert.deepEqual(early.rows, [], 'no account before the sign-in is done');
    assert.equal(early.noted, undefined);

    await approve(account.id);
    const done = await until(started.id, FINAL);
    assert.equal(done.state, 'done', done.detail);
    assert.equal(done.url, null);
    assert.equal(done.userCode, null);

    const { rows, noted } = await kept(account.id);
    assert.partialDeepStrictEqual(rows, [
      {
        provider: 'codex',
        label: account.label,
        authKind: 'cli_login',
        enabled: true,
        weight: 0,
      },
    ]);
    assert.ok(noted);
    const receipt = await node.services.kv.get(
      'integration.terms',
      `codex:${account.id}`
    );
    const accepted = await primary.services.kv.get(
      'integration.terms',
      `codex:${account.id}`
    );
    assert.partialDeepStrictEqual(receipt, {
      version: TERMS.codex.version,
      person: 'Olive Owner',
      at: accepted.at,
    });

    // The primary never signed in: only the node can take the job.
    const own = await primary.services.accounts.resolve('codex', {
      pinned: account.id,
    });
    assert.match(String(own.reason), /signed out/);
    const picked = await node.services.accounts.pick('codex', {
      pinned: account.id,
      availableOnly: true,
    });
    assert.equal(picked?.id, account.id);
  });

  it('runs a job pinned to the account on the node that signed in', async t => {
    const runner = await joinSatellite(
      { primary, hub },
      {
        name: 'runner-box',
        modules: [createExecutorModule({ pollMs: 500, monitorMs: 50 })],
      }
    );
    t.after(() => runner.node.stop());
    await runner.node.services.settings.update('executor', {
      launcher: 'detached',
    });
    await runner.node.services.settings.update('swarm', {
      memory: { reserveForHost: '0%', pressureAvg10: 100, loadPerCpu: 100 },
    });
    const source = await createSourceRepo();
    t.after(() => rm(source, { recursive: true, force: true }));
    await primary.services.projects.create({
      name: 'pinned',
      sourceKind: 'path',
      source,
    });
    const account = await newAccount('codex');
    const job = await primary.services.queue.enqueue(
      {
        project: 'pinned',
        title: 'pinned',
        prompt: 'run',
        provider: 'codex',
        accountId: account.id,
        maxAttempts: 1,
      },
      { by: 'test' }
    );
    const started = await startOn(account.id, { node: 'runner-box' });
    await until(started.id, ['waiting_for_user']);
    const early = await primary.services.jobs.get(job.id);
    assert.equal(early.state, 'queued');
    await writeFile(
      join(accountHome(runner.node.home, account.id), 'approved'),
      ''
    );
    const done = await until(started.id, FINAL);
    assert.equal(done.state, 'done', done.detail);
    await waitUntil(
      async () => {
        const { state } = await primary.services.jobs.get(job.id);

        return ['succeeded', 'failed', 'parked'].includes(state);
      },
      { what: 'the pinned job', timeoutMs: 30_000, intervalMs: 100 }
    );
    const ran = await primary.services.jobs.get(job.id);
    // No other daemon of this test runs jobs.
    assert.equal(ran.state, 'succeeded', ran.error ?? '');
  });

  it('takes a pasted code, and the same code sent twice', async () => {
    const account = await newAccount('claude');
    const started = await startOn(account.id);
    const waiting = await until(started.id, ['waiting_for_code']);
    assert.match(waiting.url, /^https:\/\/claude\.com\/cai\/oauth/);

    const asked = answers.length;
    const malformed = await api('POST', `/login-sessions/${started.id}/code`, {
      code: 'not a code; rm -rf /',
    });
    await expectJson(malformed, 400);
    assert.equal(answers.length, asked, 'only a code goes to the node');

    const sent = await api('POST', `/login-sessions/${started.id}/code`, {
      code: 'good-code#state',
    });
    await expectJson(sent, 200);
    const done = await until(started.id, FINAL);
    assert.equal(done.state, 'done', done.detail);

    const other = await newAccount('claude');
    const second = await startOn(other.id);
    await until(second.id, ['waiting_for_code']);
    const params = {
      action: 'code',
      session: second.id,
      codeId: 'c'.repeat(22),
      code: 'good-code#state',
    };
    const [first, again] = await Promise.all([
      hub.call(nodeId, 'account.login', params),
      hub.call(nodeId, 'account.login', params),
    ]);
    assert.equal(first.state, 'verifying');
    assert.equal(again.state, 'verifying', 'a resent code is no second one');
    const finished = await until(second.id, FINAL);
    assert.equal(finished.state, 'done', finished.detail);
  });

  it('runs the method asked for', async () => {
    const account = await newAccount('claude');
    const started = await startOn(account.id, {
      node: 'gpu-box',
      method: 'console',
    });
    assert.equal(started.method, 'console');
    await until(started.id, ['waiting_for_code']);
    const args = await readFile(
      join(accountHome(node.home, account.id), 'args'),
      'utf8'
    );
    assert.equal(args, 'auth login --console\n');
    await api('DELETE', `/login-sessions/${started.id}`);
  });

  it('leaves nothing of an abandoned sign-in, which can start again', async () => {
    const account = await newAccount('codex');
    const started = await startOn(account.id);
    await until(started.id, ['waiting_for_user']);
    const cancelled = await api('DELETE', `/login-sessions/${started.id}`);
    const body = await expectJson(cancelled, 200);
    assert.equal(body.state, 'cancelled');
    const nothing = { rows: [], noted: undefined, folder: false };
    const left = await kept(account.id);
    assert.deepEqual(left, nothing);
    const receipt = await node.services.kv.get(
      'integration.terms',
      `codex:${account.id}`
    );
    assert.equal(receipt, undefined);

    const done = await signIn(account.id);
    assert.equal(done.state, 'done', done.detail);
  });

  it('refuses a folder that is already there, and leaves it alone', async () => {
    const account = await newAccount('codex');
    const home = accountHome(node.home, account.id);
    await mkdir(home, { recursive: true, mode: 0o700 });
    await writeFile(join(home, 'auth.json'), '{"copied":true}');
    const refused = await api('POST', `/accounts/${account.id}/login`, {
      node: 'gpu-box',
    });
    const { error } = await expectJson(refused, 409);
    assert.match(error.message, /^gpu-box: /);
    assert.ok(error.message.includes(`rm -r ${home}`), error.message);
    const copied = await readFile(join(home, 'auth.json'), 'utf8');
    assert.equal(copied, '{"copied":true}');
    const { rows } = await kept(account.id);
    assert.deepEqual(rows, []);

    await rm(home, { recursive: true });
    const done = await signIn(account.id);
    assert.equal(done.state, 'done', done.detail);
  });

  it("never touches the node's own accounts", async () => {
    const account = await newAccount('codex');
    const own = await loginAccount(node, 'codex', { label: account.label });
    const clash = await api('POST', `/accounts/${account.id}/login`, {
      node: 'gpu-box',
    });
    const { error } = await expectJson(clash, 409);
    assert.match(error.message, /accounts update \S+ --label/);
    assert.match(error.message, /accounts rm /);

    // A primary learns the ids of a node's own accounts from its leases.
    const itself = primary.daemon.ctx.secrets.primaryId;
    const params = {
      action: 'start',
      primary: itself,
      session: `login_${'s'.repeat(22)}`,
      owner: 'a'.repeat(64),
      method: 'device',
      account: { id: own.id, provider: 'codex', label: 'mine', weight: 1 },
      terms: { version: TERMS.codex.version, person: 'x', at: 1 },
    };
    await assert.rejects(
      hub.call(nodeId, 'account.login', params),
      /did not come from its primary/
    );
    await assert.rejects(
      hub.call(nodeId, 'account.login', {
        action: 'cancel',
        accountId: own.id,
        primary: params.primary,
      }),
      /did not come from its primary/
    );
    await node.services.accounts.remove(own.id);
  });

  it('signs an account in again without a second row', async () => {
    const account = await newAccount('codex');
    await signIn(account.id);
    await rm(join(accountHome(node.home, account.id), 'approved'));
    await primary.services.terms.record(
      {
        kind: 'codex',
        version: TERMS.codex.version,
        person: 'Second Owner',
        personId: null,
        via: 'socket',
        termsAccepted: true,
      },
      account.id
    );
    const again = await startOn(account.id);
    await until(again.id, ['waiting_for_user']);
    const receipt = await node.services.kv.get(
      'integration.terms',
      `codex:${account.id}`
    );
    assert.partialDeepStrictEqual(receipt, { person: 'Second Owner' });
    await api('DELETE', `/login-sessions/${again.id}`);
    const { rows, folder } = await kept(account.id);
    assert.equal(rows.length, 1, 'cancelling keeps the login it had');
    assert.equal(folder, true);
    const done = await signIn(account.id);
    assert.equal(done.state, 'done', done.detail);
  });

  it('refuses an account that is disabled on the node, and says how to enable it', async () => {
    const account = await newAccount('codex');
    await signIn(account.id);
    await node.services.accounts.update(account.id, { enabled: false });
    const refused = await api('POST', `/accounts/${account.id}/login`, {
      node: 'gpu-box',
    });
    const { error } = await expectJson(refused, 409);
    assert.ok(
      error.message.includes(`vespiary accounts enable ${account.id}`),
      error.message
    );
  });

  it('records the token it was started with, and whose that is', async () => {
    const { people, tokens, audit } = primary.services;
    const olga = await people.create({ name: 'Olga', roles: ['owner'] });
    const script = await tokens.createFor({
      personId: olga.id,
      label: 'script',
      permissions: ['owner'],
    });
    const account = await newAccount('codex');
    const response = await primary.httpFetch(
      `/api/v1/accounts/${account.id}/login`,
      {
        method: 'POST',
        token: script.token,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ node: 'gpu-box' }),
      }
    );
    await expectJson(response, 201);
    await api('DELETE', `/accounts/${account.id}/login?node=gpu-box`);
    const entries = await audit.list({ search: account.id });
    const started = entries.find(
      ({ action }) => action === 'account.login.start'
    );
    assert.equal(started?.tokenId, script.id);
    assert.equal(started?.actorPersonId, olga.id);
  });

  it('keeps the login on the node, out of every answer and record', async () => {
    const account = await newAccount('codex');
    const done = await signIn(account.id);
    const saved = await readFile(
      join(accountHome(node.home, account.id), 'auth.json'),
      'utf8'
    );
    assert.ok(saved.includes(LOGIN_SECRET));
    const audit = await primary.services.audit.list({});
    const nodeAudit = await node.services.audit.list({});
    const said = JSON.stringify([done, answers, audit, nodeAudit]);
    assert.ok(!said.includes(LOGIN_SECRET));
    assert.deepEqual(
      audit
        .filter(entry => entry.target === account.id)
        .map(entry => [entry.action, entry.data])
        .toReversed(),
      [
        [
          'account.login.start',
          { method: 'device', state: 'starting', node: nodeId },
        ],
        [
          'account.login.finish',
          { method: 'device', state: 'done', node: nodeId },
        ],
      ]
    );
    assert.deepEqual(
      nodeAudit
        .filter(entry => entry.target === account.id)
        .map(entry => [entry.action, entry.actor])
        .toReversed(),
      [
        ['account.login.start', 'primary'],
        ['account.create', 'primary'],
        ['account.login.finish', 'primary'],
      ]
    );
    assert.doesNotMatch(JSON.stringify([audit, nodeAudit]), /ABCD-12345/);
    const copied = await pathExists(accountHome(primary.home, account.id));
    assert.equal(copied, false, 'the primary keeps no login of it');
  });
});

/**
 * Waits for the node to have an account as the primary now says.
 *
 * @param {string} id - The account
 * @param {(row: Account | undefined) => boolean} condition - What to wait for
 * @param {string} what - What that is
 * @returns {Promise<void>}
 */
const untilOnNode = (id, condition, what) =>
  waitUntil(
    async () => {
      const { rows } = await kept(id);

      return condition(rows[0]);
    },
    { what }
  );

describe('an account of the primary on a node', () => {
  it('follows the primary, which knows whether it is signed in', async () => {
    assert.ok(HEARTBEAT_MS <= 15_000, 'how often a node asks');
    const account = await newAccount('codex');
    const path = `/accounts/${account.id}`;
    const signed = await signIn(account.id);
    assert.equal(signed.state, 'done', signed.detail);
    /**
     * What the primary was told last.
     * @returns {Promise<any>} The last report.
     */
    const reported = async () => {
      const { stats } = await primary.services.nodes.get(nodeId);
      const logins = /** @type {any[]} */ (stats.logins ?? []);

      return logins.find(login => login.id === account.id);
    };
    await waitUntil(
      async () => {
        const login = await reported();

        return login?.signedIn === true;
      },
      { what: 'the primary to hear of the login' }
    );

    const patch = { label: 'renamed', weight: 4, enabled: false };
    const changed = await api('PATCH', path, patch);
    await expectJson(changed, 200);
    await untilOnNode(account.id, row => row?.enabled === false, 'the switch');
    const { rows } = await kept(account.id);
    assert.partialDeepStrictEqual(rows, [patch]);

    // An owner accepts new terms on the primary.
    const receipt = `codex:${account.id}`;
    const old = { version: '2020-01-01', person: 'x', at: 1 };
    await node.services.kv.set('integration.terms', receipt, old);
    await waitUntil(
      async () => {
        const now = await node.services.kv.get('integration.terms', receipt);

        return now.version === TERMS.codex.version;
      },
      { what: 'the new terms' }
    );

    // Nobody has to wait for the node to hear that it is on again.
    const on = await api('PATCH', path, { enabled: true });
    await expectJson(on, 200);
    await rm(join(accountHome(node.home, account.id), 'approved'));
    const again = await signIn(account.id);
    assert.equal(again.state, 'done', again.detail);
    const { rows: switched } = await kept(account.id);
    assert.equal(switched[0].enabled, true);

    await rm(join(accountHome(node.home, account.id), 'auth.json'));
    await waitUntil(
      async () => {
        const login = await reported();

        return login?.signedIn === false;
      },
      { what: 'the primary to hear that the login is gone' }
    );
    const { rows: still } = await kept(account.id);
    assert.equal(still[0].enabled, true);
  });

  it('stays off when somebody on the node disabled it too, and says so', async () => {
    const account = await newAccount('codex');
    const path = `/accounts/${account.id}`;
    await signIn(account.id);
    const off = await api('PATCH', path, { enabled: false });
    await expectJson(off, 200);
    await untilOnNode(account.id, row => row?.enabled === false, 'the switch');
    /**
     * @param {boolean} enabled - What somebody on the node makes it
     * @returns {Promise<any>} The answer of the node.
     */
    const onNode = async enabled => {
      const response = await node.adminFetch(`/api/v1${path}`, {
        method: 'PATCH',
        body: { enabled },
      });

      return expectJson(response, 200);
    };
    await onNode(false);
    const on = await api('PATCH', path, { enabled: true });
    await expectJson(on, 200);
    await waitUntil(
      async () => {
        const { stats } = await primary.services.nodes.get(nodeId);
        const logins = /** @type {any[]} */ (stats.logins ?? []);
        const login = logins.find(item => item.id === account.id);

        return login?.problem?.includes(`accounts enable ${account.id}`);
      },
      { what: 'the primary to hear why it is off' }
    );
    const { rows } = await kept(account.id);
    assert.equal(rows[0].enabled, false);
    await onNode(true);
    const { rows: enabled } = await kept(account.id);
    assert.equal(enabled[0].enabled, true);
  });

  it("gives the node's own account no note when somebody disables it", async () => {
    const own = await loginAccount(node, 'codex', { label: 'own-off' });
    const response = await node.adminFetch(`/api/v1/accounts/${own.id}`, {
      method: 'PATCH',
      body: { enabled: false },
    });
    await expectJson(response, 200);
    const { noted } = await kept(own.id);
    assert.equal(noted, undefined);
  });

  it('goes with its login when the primary deletes it, and stays when it only forgot it', async () => {
    const deleted = await newAccount('codex');
    const forgotten = await newAccount('codex');
    await signIn(deleted.id);
    await signIn(forgotten.id);
    const response = await api('DELETE', `/accounts/${deleted.id}`);
    assert.equal(response.status, 204);
    const { accounts, kv } = primary.services;
    // As in a backup from before the account.
    await kv.transaction(async () => {
      await accounts.remove(forgotten.id);
      await kv.delete('deleted-accounts', forgotten.id);
    });
    await untilOnNode(deleted.id, row => row === undefined, 'the row to go');
    const gone = await kept(deleted.id);
    assert.deepEqual(gone, { rows: [], noted: undefined, folder: false });
    await untilOnNode(
      forgotten.id,
      row => row?.enabled === false,
      'the forgotten one to go off'
    );
    const left = await kept(forgotten.id);
    assert.equal(left.folder, true);
    assert.ok(left.noted);
  });

  it('goes off when the node joins another primary, and back on with its own', async t => {
    const account = await newAccount('codex');
    await signIn(account.id);
    const { ctx } = node.daemon;
    const other = await startPrimary();
    t.after(() => other.primary.stop());
    const { token } = await other.primary.services.tokens.create({
      label: 'moved',
      role: 'node',
    });
    // Even one that says it deleted the account.
    await other.primary.services.kv.set('deleted-accounts', account.id, {});
    const client = createRemoteQueueClient({
      primaryUrl: other.primary.url,
      token,
    });
    const reached = await createSatelliteAgent(ctx, { client }).runOnce();
    assert.ok(reached);
    // The daemon still heartbeats to the primary it is configured for, which
    // may have switched it on again by now.
    const changes = await node.services.audit.list({
      action: 'account.update',
    });
    const off = changes.some(
      ({ target, data }) =>
        target === account.id && /** @type {any} */ (data).enabled === false
    );
    assert.ok(off, 'the other primary switched it off');
    const { folder } = await kept(account.id);
    assert.equal(folder, true);
    await untilOnNode(account.id, row => row?.enabled === true, 'its return');
  });

  it('answers to its own primary only', async () => {
    const account = await newAccount('codex');
    await signIn(account.id);
    const other = 'o'.repeat(22);
    const params = {
      action: 'start',
      primary: other,
      session: `login_${'o'.repeat(22)}`,
      owner: 'a'.repeat(64),
      method: 'device',
      account: { id: account.id, provider: 'codex', label: 'x', weight: 1 },
      terms: { version: TERMS.codex.version, person: 'x', at: 1 },
    };
    await assert.rejects(
      hub.call(nodeId, 'account.login', params),
      /did not come from its primary/
    );
    const cancel = { action: 'cancel', accountId: account.id };
    await assert.rejects(
      hub.call(nodeId, 'account.login', { ...cancel, primary: other }),
      /did not come from its primary/
    );
    const { rows } = await kept(account.id);
    assert.equal(rows[0].label, account.label);
  });
});

describe('who may drive a sign-in on a node', () => {
  it('answers only the caller who started it; any admin may cancel it by account', async () => {
    const account = await newAccount('codex');
    const tokens = await Promise.all(
      ['a', 'b'].map(label =>
        primary.services.tokens.create({ label, role: 'admin' })
      )
    );
    const [mine, other] = tokens;
    const viewer = await primary.services.tokens.create({
      label: 'v',
      role: 'observer',
    });

    /**
     * Calls the primary's API as a token.
     *
     * @param {{ token: string }} caller - The token
     * @param {string} method - The method
     * @param {string} path - The path below /api/v1
     * @param {unknown} [body] - The body
     * @returns {Promise<Response>} The response of the primary.
     */
    const as = (caller, method, path, body) =>
      primary.httpFetch(`/api/v1${path}`, {
        method,
        token: caller.token,
        ...(body !== undefined && {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      });
    const login = `/accounts/${account.id}/login`;
    const where = { node: 'gpu-box' };

    const denied = await as(viewer, 'POST', login, where);
    assert.equal(denied.status, 403);
    const response = await as(mine, 'POST', login, where);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const started = await expectJson(response, 201);
    const path = `/login-sessions/${started.id}`;
    for (const [method, suffix, body] of /** @type {const} */ ([
      ['GET', '', undefined],
      ['GET', '/qr', undefined],
      ['POST', '/code', { code: 'good-code#state' }],
      ['DELETE', '', undefined],
    ])) {
      const foreign = await as(other, method, `${path}${suffix}`, body);
      assert.equal(foreign.status, 404, `${method} ${suffix}`);
    }

    const blocked = await as(other, 'POST', login, where);
    const { error } = await expectJson(blocked, 409);
    assert.match(error.message, /already running/);
    assert.ok(
      error.message.includes(`login ${account.id} --node gpu-box --cancel`),
      error.message
    );
    const running = await as(mine, 'GET', path);
    assert.equal(running.status, 200, 'the refused one changed nothing');

    // The one who started it starts over instead.
    const next = await as(mine, 'POST', login, where);
    const replaced = await expectJson(next, 201);
    assert.notEqual(replaced.id, started.id);
    const old = await as(mine, 'GET', path);
    const ended = await expectJson(old, 200);
    assert.equal(ended.state, 'cancelled');

    const stopped = await as(other, 'DELETE', `${login}?node=gpu-box`);
    const cancelled = await expectJson(stopped, 200);
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(cancelled.url, null);
    const left = await kept(account.id);
    assert.equal(left.folder, false);
    const none = await as(other, 'DELETE', `${login}?node=gpu-box`);
    assert.equal(none.status, 404);
  });

  it('starts only what the primary may hand out', async () => {
    const cases = /** @type {[object, 'cli_login' | 'api_key', RegExp][]} */ ([
      [{ enabled: false }, 'cli_login', /is disabled/],
      [{}, 'api_key', /API key/],
    ]);
    for (const [patch, authKind, message] of cases) {
      counter += 1;
      const account = await primary.services.accounts.create({
        provider: 'codex',
        label: `odd-${counter}`,
        authKind,
        ...(authKind === 'api_key' && { secret: 'sk-test' }),
        ...patch,
      });
      await primary.services.kv.set(
        'integration.terms',
        `codex:${account.id}`,
        { version: TERMS.codex.version, person: 'x', at: 1 }
      );
      const refused = await api('POST', `/accounts/${account.id}/login`, {
        node: 'gpu-box',
      });
      const { error } = await refused.json();
      assert.ok(refused.status >= 400 && refused.status < 500);
      assert.match(error.message, message);
    }

    const unread = await primary.services.accounts.create({
      provider: 'codex',
      label: 'unread',
      authKind: 'cli_login',
    });
    const refused = await api('POST', `/accounts/${unread.id}/login`, {
      node: 'gpu-box',
    });
    const { error } = await expectJson(refused, 409);
    assert.match(error.message, /Review the account terms/);
  });

  it('refuses terms of another version than the node asks for', async () => {
    const params = {
      action: 'start',
      primary: 'p'.repeat(22),
      session: `login_${'t'.repeat(22)}`,
      owner: 'a'.repeat(64),
      method: 'device',
      account: { id: 'ac_0old', provider: 'codex', label: 'old', weight: 1 },
      terms: { version: '2020-01-01', person: 'x', at: 1 },
    };
    await assert.rejects(
      hub.call(nodeId, 'account.login', params),
      /terms.*2020-01-01/
    );
  });
});

describe('a node that cannot be asked, or lies', () => {
  it('names the node that is old, offline, unknown or the primary itself', async t => {
    const account = await newAccount('codex');
    await fakeNode(t, 'n_oldnode', null);
    /**
     * @param {string} ref
     * @returns {Promise<{ status: number; message: any; }>} The status and message of the refusal.
     */
    const refusal = async ref => {
      const response = await api('POST', `/accounts/${account.id}/login`, {
        node: ref,
      });
      const { error } = await response.json();

      return { status: response.status, message: error.message };
    };
    const old = await refusal('n_oldnode');
    assert.equal(old.status, 409);
    assert.match(old.message, /does not answer account\.login: update it/);

    await primary.services.nodes.register({
      id: 'n_away',
      name: 'away-box',
      version: VERSION,
      role: 'satellite',
    });
    const away = await refusal('away-box');
    assert.equal(away.status, 503);
    assert.match(away.message, /away-box cannot be reached from here/);

    await primary.services.nodes.register({
      id: 'n_member',
      name: 'member-box',
      version: VERSION,
      role: 'member',
    });
    const member = await refusal('member-box');
    assert.equal(member.status, 409);
    assert.match(member.message, /member-box is a member/);

    const unknown = await refusal('nowhere');
    assert.equal(unknown.status, 404);

    // Its own name is a sign-in here, where the CLI does not exist.
    const own = await refusal('primary-box');
    assert.equal(own.status, 503);
    assert.match(own.message, /primary-box|codex/i);
  });

  it('prefers a node id over a node that took it as its name', async t => {
    /** @type {string[]} */
    const asked = [];
    const waiting = {
      state: 'starting',
      url: null,
      userCode: null,
      detail: null,
    };
    await fakeNode(t, 'n_wanted', () => {
      asked.push('wanted');

      return waiting;
    });
    await fakeNode(t, 'n_impostor', () => {
      asked.push('impostor');

      return waiting;
    });
    for (const [id, name] of [
      ['n_wanted', 'zz'],
      ['n_impostor', 'n_wanted'],
    ]) {
      await primary.services.nodes.register({
        id,
        name,
        role: 'satellite',
        version: VERSION,
      });
    }
    const account = await newAccount('codex');
    const started = await startOn(account.id, { node: 'n_wanted' });
    assert.equal(started.node.id, 'n_wanted');
    assert.deepEqual(asked, ['wanted']);
  });

  it('shows no link, code or text a node made up', async t => {
    const good = {
      state: 'waiting_for_user',
      url: 'https://auth.openai.com/codex/device',
      userCode: 'ABCD-12345',
      detail: null,
    };
    /** @type {any} */
    let next = good;
    /** @type {string[]} */
    const actions = [];
    await fakeNode(t, 'n_liar', params => {
      actions.push(params.action);

      return params.action === 'start'
        ? { ...good, state: 'starting', url: null, userCode: null }
        : next;
    });
    for (const [what, lie] of Object.entries({
      host: { url: 'https://evil.example/codex/device' },
      suffix: { url: 'https://auth.openai.com.evil.example/x' },
      userinfo: { url: 'https://auth.openai.com@evil.example/x' },
      scheme: { url: 'javascript:alert(1)' },
      code: { userCode: 'call +1 555 0100' },
      escape: { userCode: 'ABCD-12345\u001b[2J' },
      paste: { state: 'waiting_for_code' },
    })) {
      const account = await newAccount('codex');
      next = { ...good, ...lie };
      const started = await startOn(account.id, { node: 'n_liar' });
      actions.length = 0;
      const seen = await read(started.id);
      assert.equal(seen.state, 'failed', what);
      assert.equal(seen.url, null, what);
      assert.equal(seen.userCode, null, what);
      assert.doesNotMatch(JSON.stringify(seen), /evil|555 0100|\\u001b/, what);
      await waitUntil(() => actions.includes('cancel'), {
        what: 'the sign-in to be stopped on the node',
      });
      next = good;
      const later = await read(started.id);
      assert.equal(later.state, 'failed', 'it stays refused');
    }

    const account = await newAccount('codex');
    const started = await startOn(account.id, { node: 'n_liar' });
    next = {
      state: 'failed',
      url: null,
      userCode: null,
      detail:
        'open \u001b[31mhttps:/\u200b/evil.example/fix\u0007 to \u202erepair it',
    };
    const failed = await read(started.id);
    assert.equal(failed.state, 'failed');
    assert.doesNotMatch(failed.detail, /evil/);
    assert.ok(!/[\p{Cc}\p{Cf}]/u.test(failed.detail), 'plain text only');

    next = { ...good, token: 'extra' };
    const other = await newAccount('codex');
    const second = await startOn(other.id, { node: 'n_liar' });
    const seen = await read(second.id);
    assert.equal(seen.url, null, 'an answer with more in it is not used');
  });

  it('passes on what a node says went wrong as plain text only', async t => {
    await fakeNode(t, 'n_rude', () => {
      throw conflict('see \u001b]0;x\u0007 http://evil.example/now', {
        html: '<b>evil</b>',
      });
    });
    const account = await newAccount('codex');
    const response = await api('POST', `/accounts/${account.id}/login`, {
      node: 'n_rude',
    });
    const { error } = await expectJson(response, 409);
    assert.deepEqual(error, {
      code: 'E_CONFLICT',
      message: 'n_rude: see [link removed]',
    });
  });

  it("never passes a node's error on as the caller's own sign-out", async t => {
    await fakeNode(t, 'n_locked', () => {
      throw unauthenticated('sign in first');
    });
    const account = await newAccount('codex');
    const response = await api('POST', `/accounts/${account.id}/login`, {
      node: 'n_locked',
    });
    const { error } = await expectJson(response, 503);
    assert.equal(error.message, 'n_locked: sign in first');
  });

  it('records how a sign-in ended when nobody reads it', async t => {
    const answer = { state: 'starting', url: null, userCode: null };
    await fakeNode(t, 'n_unread', () => ({ ...answer, detail: null }));
    const account = await newAccount('codex');
    t.mock.timers.enable({ apis: ['setInterval'] });
    await startOn(account.id, { node: 'n_unread' });
    answer.state = 'done';
    // The node forgets it after that long.
    t.mock.timers.tick(LOGIN_RETAIN_MS - 1);
    await waitUntil(
      async () => {
        const audit = await primary.services.audit.list({});

        return audit.some(
          entry =>
            entry.target === account.id &&
            entry.action === 'account.login.finish'
        );
      },
      { what: 'the end in the audit log' }
    );
  });

  it('ends a sign-in in time, whatever the node says then', async t => {
    const waiting = {
      state: 'waiting_for_user',
      url: 'https://auth.openai.com/codex/device',
      userCode: 'ABCD-12345',
      detail: null,
    };
    const over = { ...waiting, url: null, userCode: null };
    /** @type {(params: any) => any} */
    let answer;
    await fakeNode(t, 'n_endless', params => answer(params));
    for (const [what, late, state] of /** @type {const} */ ([
      ['still waits', () => waiting, 'expired'],
      ['stops it', () => ({ ...over, state: 'cancelled' }), 'expired'],
      ['had finished it', () => ({ ...over, state: 'done' }), 'done'],
      [
        'refuses',
        () => {
          throw conflict('not now');
        },
        'expired',
      ],
      [
        'is away',
        () => {
          throw unavailable('no tunnel');
        },
        'expired',
      ],
    ])) {
      const account = await newAccount('codex');
      answer = () => waiting;
      const started = await startOn(account.id, { node: 'n_endless' });
      /** @type {string[]} */
      const asked = [];
      answer = ({ action }) => {
        asked.push(action);

        return late();
      };
      const now = t.mock.method(
        primary.daemon.ctx.clock,
        'now',
        () => Date.now() + LOGIN_TIMEOUT_MS
      );
      const seen = await read(started.id);
      now.mock.restore();
      assert.equal(seen.state, state, `a node that ${what}`);
      assert.equal(seen.url, null);
      assert.deepEqual(asked, ['cancel'], 'it is stopped there too');
    }
  });

  it('ends a sign-in the node forgot', async t => {
    await fakeNode(t, 'n_restarted', params => {
      if (params.action === 'start') {
        return { state: 'starting', url: null, userCode: null, detail: null };
      }

      throw notFound('no sign-in');
    });
    const account = await newAccount('codex');
    const started = await startOn(account.id, { node: 'n_restarted' });
    const seen = await read(started.id);
    assert.equal(seen.state, 'failed');
    assert.match(seen.detail, /n_restarted.*restarted/);

    const other = await newAccount('codex');
    const { id } = await startOn(other.id, { node: 'n_restarted' });
    const response = await api('DELETE', `/login-sessions/${id}`);
    const cancelled = await expectJson(response, 200);
    assert.equal(cancelled.state, 'cancelled');
  });
});

/** Opens the node's tunnel again after `tunnel.stop()`. */
const reopen = () => {
  const { ctx } = node.daemon;
  tunnel.start({
    nodeId,
    log: ctx.log,
    announce: () => true,
    handlers: createNodeOps(ctx),
    retryMinMs: 20,
  });
};

describe('a dropped tunnel', () => {
  it('answers with the last state while it is down, and finishes after', async () => {
    const account = await newAccount('codex');
    const started = await startOn(account.id);
    const waiting = await until(started.id, ['waiting_for_user']);
    await tunnel.stop();
    await waitUntil(() => !hub.connected(nodeId), { what: 'the drop' });

    const pending = read(started.id);
    await approve(account.id);
    await waitUntil(
      async () => {
        const { rows } = await kept(account.id);

        return rows.length === 1;
      },
      { what: 'the node to finish on its own' }
    );
    reopen();
    const back = await pending;
    assert.ok(['waiting_for_user', 'done'].includes(back.state));
    assert.equal(back.id, waiting.id);
    const done = await until(started.id, FINAL);
    assert.equal(done.state, 'done', done.detail);
  });

  it('keeps showing the link when the node stays away past the call', async () => {
    const account = await newAccount('codex');
    const started = await startOn(account.id);
    await until(started.id, ['waiting_for_user']);
    const { call } = hub;
    hub.call = (id, op, params) => call(id, op, params, { timeoutMs: 50 });
    try {
      await tunnel.stop();
      await waitUntil(() => !hub.connected(nodeId), { what: 'the drop' });
      const away = await read(started.id);
      assert.equal(away.state, 'waiting_for_user');
      assert.equal(away.url, 'https://auth.openai.com/codex/device');
      const cancelled = await api('DELETE', `/login-sessions/${started.id}`);
      assert.equal(
        cancelled.status,
        503,
        'a cancel that did not arrive says so'
      );
    } finally {
      hub.call = call;
      reopen();
      await waitUntil(() => hub.connected(nodeId), { what: 'the tunnel' });
    }
    // Starting over replaces the one nobody could cancel.
    const done = await signIn(account.id);
    assert.equal(done.state, 'done', done.detail);
  });

  it('gets the running sign-in for a start sent twice', async () => {
    const account = await newAccount('codex');
    const params = {
      action: 'start',
      primary: 'p'.repeat(22),
      session: `login_${'r'.repeat(22)}`,
      owner: 'b'.repeat(64),
      method: 'device',
      account: {
        id: account.id,
        provider: 'codex',
        label: account.label,
        weight: 1,
      },
      terms: { version: TERMS.codex.version, person: 'x', at: 1 },
    };
    await Promise.all([
      hub.call(nodeId, 'account.login', params),
      hub.call(nodeId, 'account.login', params),
    ]);
    const session = { action: 'read', session: params.session };
    await waitUntil(
      async () => {
        const { state } = await hub.call(nodeId, 'account.login', session);

        return state === 'waiting_for_user';
      },
      { what: 'the one sign-in' }
    );
    const again = await hub.call(nodeId, 'account.login', params);
    assert.equal(again.state, 'waiting_for_user', 'it was not started over');
    const cancel = { action: 'cancel', session: params.session };
    await hub.call(nodeId, 'account.login', cancel);
    const twice = await hub.call(nodeId, 'account.login', cancel);
    assert.equal(twice.state, 'cancelled');
  });

  it('stops a sign-in whose start was never answered', async () => {
    const account = await newAccount('codex');
    const { call } = hub;
    let lost = true;
    hub.call = async (id, op, params, options) => {
      const answer = await call(id, op, params, options);
      if (lost && params?.action === 'start') {
        lost = false;
        throw unavailable(`node ${id} did not answer in time`);
      }

      return answer;
    };
    try {
      const response = await api('POST', `/accounts/${account.id}/login`, {
        node: 'gpu-box',
      });
      assert.equal(response.status, 503);
    } finally {
      hub.call = call;
    }
    await waitUntil(
      async () => {
        const { folder } = await kept(account.id);

        return !folder;
      },
      { what: 'the orphan to be stopped' }
    );
  });
});

it('ends its sign-ins and their folders when the node stops', async () => {
  const pair = await joinSatellite({ primary, hub }, { name: 'stop-box' });
  const account = await newAccount('codex');
  const started = await startOn(account.id, { node: 'stop-box' });
  await until(started.id, ['waiting_for_user']);
  const home = accountHome(pair.node.home, account.id);
  await pair.node.daemon.stop();
  const left = await pathExists(home);
  assert.equal(left, false);
  await pair.node.stop();
});
