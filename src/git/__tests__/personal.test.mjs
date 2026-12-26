import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createAuthenticator } from '#api/auth/__tests__/fixtures/authenticator.mjs';
import { createBrowser } from '#api/auth/__tests__/fixtures/browser.mjs';
import { createAuthModule } from '#api/auth/index.mjs';
import { giverOf } from '#api/auth/passkeys.mjs';
import { MINUTE_MS } from '#core/constants.mjs';
import { createGitModule } from '#git/index.mjs';
import { inboxOf } from '#services/notifications.mjs';
import { signIn, startTestDaemon } from '#test/daemon.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { ageSessions, withStore } from '#test/sessions.mjs';
import { waitUntil } from '#test/wait.mjs';

/** @import { TestBrowser } from '#api/auth/__tests__/fixtures/browser.mjs' */
/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { FastifyInstance } from 'fastify' */
/** @import { BrowserFetch, BrowserJson } from '#api/auth/__tests__/fixtures/browser.mjs' */
/** @import { RunResult } from '../../store/types.d.ts' */

const FAKE_CLI = fileURLToPath(import.meta.resolve('#test/fake-git-cli.mjs'));
const MINE = '/api/v1/auth/profile/git';

/** Who each token is on each host. */
const USERS = /** @type {Record<string, any>} */ ({
  'gh-alice': { id: 34, login: 'alice', emails: ['alice@example.org'] },
  'gh-alice-two': { id: 34, login: 'alice', emails: ['alice@example.org'] },
  'gh-claudio': { id: 12, login: 'claudio', emails: ['claudio@example.org'] },
  // A fine-grained token without the permission for the addresses.
  'gh-few-rights': { id: 56, login: 'few', emails: null },
  gho_claudio_code: {
    id: 12,
    login: 'claudio',
    emails: ['claudio@example.org'],
  },
  'tea-bob': { id: 7, login: 'bob', emails: ['bob@example.com'] },
});

/**
 * @param {{ headers: Record<string, string> }} call - A request
 * @returns {any} The signed-in user of the request.
 */
const userOf = ({ headers }) =>
  USERS[String(headers.authorization).replace(/^\S+ /, '')];

const REFUSED = { status: 401, body: { message: 'Bad credentials' } };

/** What the host answers for a user's addresses in place of the list. */
const FAILURES = /** @type {Record<string, any>} */ ({});

/** What happens while a host is asked whose a token is. */
let meanwhile = async () => {};

/**
 * @param {any} call - A request for the signed-in user
 * @returns {Promise<{ status: number; body: { message: string; }; } | { body: { id: any; login: any; }; }>} The status and body of the answer.
 */
const user = async call => {
  await meanwhile();
  const found = userOf(call);

  return found ? { body: { id: found.id, login: found.login } } : REFUSED;
};

/**
 * @param {any} call - A request for their addresses
 * @returns {any} The confirmed addresses.
 */
const emails = call => {
  const found = userOf(call);

  if (FAILURES[found?.login]) {
    return FAILURES[found.login];
  }
  if (!found?.emails) {
    return { status: 403, body: { message: 'Resource not accessible' } };
  }

  return {
    body: [
      ...found.emails.map((/** @type {string} */ email) => ({
        email,
        verified: true,
      })),
      { email: `pending@${found.login}.example`, verified: false },
    ],
  };
};

const host = createFakeHost({
  'GET https://api.github.com/user': user,
  'GET https://api.github.com/user/emails': emails,
  'GET https://git.example.com/api/v1/user': user,
  'GET https://git.example.com/api/v1/user/emails': emails,
  'GET https://gitlab.com/api/v4/user': call => ({
    body: {
      id: 1,
      username: 'alice',
      email: 'alice@lab.example',
      confirmed_at: String(call.headers.authorization).endsWith('-pending')
        ? null
        : '2026-01-01T00:00:00Z',
    },
  }),
  'GET https://gitlab.com/api/v4/personal_access_tokens/self': {
    body: { scopes: ['api'], expires_at: '2099-01-01' },
  },
});

/** @type {TestDaemon} */
let d;

/**
 * Registers a passkey in a browser, which signs it in.
 *
 * @param {TestBrowser} browser - The browser
 * @param {Record<string, unknown>} body - What allows it
 */
const register = async (browser, body) => {
  const passkey = createAuthenticator();
  const begun = await browser.json('/api/v1/auth/register/options', { body });
  assert.equal(begun.status, 200, JSON.stringify(begun.body));
  const response = passkey.register(begun.body.options, browser.origin);
  const done = await browser.json('/api/v1/auth/register/verify', {
    body: { ceremonyId: begun.body.ceremonyId, response },
  });
  assert.equal(done.status, 201, JSON.stringify(done.body));
};

/**
 * A new person, signed in to a browser of their own.
 *
 * @param {string} name - Their name
 * @param {any[]} [roles] - What they are
 * @returns {Promise<{ id: string; browser: { base: string; origin: string; jar: Map<string, string>; setCookies: string[]; fetch: BrowserFetch; json: BrowserJson; }; passkey: string; }>} The person and their browser.
 */
const enter = async (name, roles = ['member']) => {
  const person = await d.services.people.create({ name, roles });
  const browser = createBrowser(d.url);
  const { headers } = await signIn(d, person.id);
  const [cookie = '', session = ''] = headers.cookie.split('=');
  browser.jar.set(cookie, session);

  return { id: person.id, browser, passkey: `cred-${person.id}` };
};

/** @typedef {Awaited<ReturnType<typeof enter>>} Entered */

/**
 * Connects an account as the dashboard does: terms first.
 *
 * @param {Entered} who - Whose browser
 * @param {any} body - The request
 * @param {{ path?: string, kind?: string }} [options] - Which route, and what
 * the host is
 * @returns {Promise<{ status: number; body: any; }>} The status and body of the answer.
 */
const connect = async (who, body, options = {}) => {
  const { path = `${MINE}/accounts`, kind = 'github' } = options;
  const terms = await who.browser.json('/api/v1/integrations/terms/challenge', {
    body: { kind },
  });
  assert.equal(terms.status, 200, JSON.stringify(terms.body));
  const { challengeId, termsVersion } = terms.body;

  return who.browser.json(path, {
    body: { ...body, accepted: true, challengeId, termsVersion },
  });
};

/**
 * Connects an account that has to work.
 *
 * @param {Entered} who - Whose browser
 * @param {string} token - The token
 * @param {string} [label] - What they call it
 * @returns {Promise<string>} The account's id
 */
const connected = async (who, token, label = 'GitHub') => {
  const answer = await connect(who, {
    label,
    host: 'github.com',
    method: 'token',
    token,
  });
  assert.equal(answer.status, 201, JSON.stringify(answer.body));

  return answer.body.id;
};

/**
 * @param {Entered} who - Whose Git
 * @returns {Promise<any>} What the person sees of Git.
 */
const mine = async who => {
  const answer = await who.browser.json(MINE);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));

  return answer.body;
};

/**
 * What the database holds of people's Git.
 *
 * @returns {Promise<{ accounts: number, profiles: number, secrets: number }>}
 */
const stored = () =>
  withStore(d, async store => {
    const row = await store.get(
      `SELECT (SELECT COUNT(*) FROM git_accounts WHERE person_id IS NOT NULL) AS accounts,
        (SELECT COUNT(*) FROM git_profiles WHERE person_id IS NOT NULL) AS profiles,
        (SELECT COUNT(*) FROM secrets) AS secrets`
    );

    return {
      accounts: Number(row?.accounts),
      profiles: Number(row?.profiles),
      secrets: Number(row?.secrets),
    };
  });

/**
 * What was written down of the terms accepted for a GitHub account.
 *
 * @param {string} id - The account
 * @returns {Promise<string>} The receipt
 */
const receiptOf = id =>
  withStore(d, async store => {
    const row = await store.get(
      "SELECT value FROM kv WHERE namespace = 'integration.terms' AND key = ?",
      [`github:${id}`]
    );

    return String(row?.value);
  });

/** @returns {Promise<string[]>} The gh and glab logins on disk */
const logins = async () => {
  try {
    const names = await readdir(join(d.home, 'git', 'cli-logins'));

    return names;
  } catch {
    return [];
  }
};

/**
 * Removes a person from the server, as an owner would.
 *
 * @param {string} id - The person
 */
const removePerson = async id => {
  const response = await d.adminFetch(`/api/v1/people/${id}`, {
    method: 'DELETE',
  });
  assert.equal(response.status, 204);
};

/** The titles in a person's bell.
 *
 * @param {string} id - The person
 * @returns {Promise<string[]>} The titles.
 */
const bell = async id => {
  const person = await d.services.people.get(id);
  const inbox = await inboxOf(d.services, person, Date.now());

  return inbox.items.map(row => `${row.title}: ${row.detail}`);
};

/** Lets a token say whose it is, as tokens of people will. */
const tokensOfPeople = /** @type {any} */ ({
  name: 'tokens-of-people',
  /** @param {FastifyInstance} app - The API */
  routes: app => {
    app.addHook('preValidation', async request => {
      const person = request.headers['x-person'];
      if (request.auth?.via === 'token' && person) {
        request.auth.personId = String(person);
      }
    });
  },
});

/**
 * What the fake gh does next.
 *
 * @param {Record<string, unknown>} config - The token, and how long the person
 * takes to enter the code
 * @param {string} [home] - Another daemon's home
 * @returns {Promise<void>} Settles once the fake is written.
 */
const setCli = (config, home = d.home) =>
  writeFile(
    join(home, 'git', 'fake-git-cli.json'),
    JSON.stringify({ token: 'gho_claudio_code', ...config })
  );

/**
 * Starts a sign-in with a code.
 *
 * @param {Entered} who - Whose browser
 * @param {string} [label] - What they call the account
 * @returns {Promise<any>} The answer
 */
const startSignIn = (who, label = 'GitHub') =>
  connect(who, { label, host: 'github.com' }, { path: `${MINE}/device` });

/**
 * Follows a sign-in until it ends.
 *
 * @param {Entered} who - Whose browser
 * @param {any} started - What `startSignIn` answered
 * @returns {Promise<any>} How it ended
 */
const ended = async (who, started) => {
  assert.equal(started.status, 201, JSON.stringify(started.body));
  /** @type {any} */
  let view;
  await waitUntil(
    async () => {
      const answer = await who.browser.json(
        `${MINE}/device/${started.body.id}/poll`,
        { body: {} }
      );
      view = answer.body;

      return view.state !== 'waiting';
    },
    { what: 'gh to sign in', intervalMs: 50 }
  );

  return view;
};

/**
 * Signs in to an account with a code.
 *
 * @param {Entered} who - Whose browser
 * @param {string} [label] - What they call the account
 * @returns {Promise<any>} How it ended
 */
const signedIn = async (who, label) => {
  const started = await startSignIn(who, label);

  return ended(who, started);
};

before(async () => {
  d = await startTestDaemon({
    modules: [
      tokensOfPeople,
      createAuthModule(),
      createGitModule({ fetch: host.fetch, gh: FAKE_CLI, glab: FAKE_CLI }),
    ],
  });
  const { git } = d.services;

  for (const [name, type] of /** @type {const} */ ([
    ['git.example.com', 'gitea'],
    ['git.plain.example', 'generic'],
  ])) {
    await git.createAccount({
      label: name,
      host: name,
      hostType: type,
      method: 'token',
      secret: `shared-${name}`,
    });
  }

  await mkdir(join(d.home, 'git'), { recursive: true });
  await setCli({});
});

after(() => d.stop());

describe("a person's own Git accounts", () => {
  it('are connected, tested, renewed and removed by themselves', async () => {
    const alice = await enter('Alice');
    const id = await connected(alice, 'gh-alice');
    const own = await mine(alice);
    assert.deepEqual(own.accounts, [
      {
        id,
        label: 'GitHub',
        host: 'github.com',
        hostType: 'github',
        method: 'token',
        login: 'alice',
        publicKey: null,
        expiresAt: null,
        check: own.accounts[0].check,
        emails: ['alice@example.org', '34+alice@users.noreply.github.com'],
        isDefault: true,
      },
    ]);
    assert.equal(own.accounts[0].check.status, 'ok');
    assert.deepEqual(own.hosts, [
      { host: 'github.com', hostType: 'github' },
      { host: 'gitlab.com', hostType: 'gitlab' },
      { host: 'git.example.com', hostType: 'gitea' },
      { host: 'git.plain.example', hostType: 'generic' },
    ]);
    assert.doesNotMatch(JSON.stringify(own), /gh-alice|secret/i);

    const tested = await alice.browser.json(`${MINE}/accounts/${id}/test`, {
      body: {},
    });
    assert.equal(tested.body.status, 'ok', JSON.stringify(tested.body));

    // A token that does not work, or is somebody else's, replaces nothing.
    for (const [token, message] of /** @type {const} */ ([
      ['gh-wrong', /401|credentials/i],
      ['gh-claudio', /GitHub is alice, but this signs in as claudio/],
    ])) {
      const refused = await alice.browser.json(`${MINE}/accounts/${id}`, {
        method: 'PATCH',
        body: { token },
      });
      assert.ok(refused.status >= 400, token);
      assert.match(refused.body.error.message, message);
    }
    const git = d.services.git.of(alice.id);
    const { secretRef } = await git.getAccount(id);
    const kept = await d.services.secrets.resolve(secretRef);
    assert.equal(kept, 'gh-alice');

    const renewed = await alice.browser.json(`${MINE}/accounts/${id}`, {
      method: 'PATCH',
      body: { token: 'gh-alice-two' },
    });
    assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
    const next = await d.services.secrets.resolve(secretRef);
    assert.equal(next, 'gh-alice-two');

    const removed = await alice.browser.fetch(`${MINE}/accounts/${id}`, {
      method: 'DELETE',
    });
    assert.equal(removed.status, 204);
    const left = await mine(alice);
    assert.deepEqual(left.accounts, []);
    const entries = await d.services.audit.list({ actor: 'passkey:Laptop' });
    const written = entries.filter(entry => entry.target === id);
    assert.deepEqual(
      written.map(entry => [entry.action, entry.actorPersonId]),
      [
        ['git.personal.remove', alice.id],
        ['git.personal.renew', alice.id],
        ['git.personal.connect', alice.id],
      ]
    );
    assert.doesNotMatch(JSON.stringify(written), /"GitHub"/);
  });

  it('are out of reach for everybody else, however they ask', async () => {
    const ada = await enter('Ada');
    const olive = await enter('Olive', ['owner']);
    const id = await connected(ada, 'gh-alice');
    const change = { method: 'PATCH', body: { token: 'gh-claudio' } };
    const body = {
      label: 'mine',
      host: 'github.com',
      method: 'token',
      token: 'gh-claudio',
    };

    // An owner in their own session, with the id of somebody else's account.
    for (const [path, init] of /** @type {const} */ ([
      [`${MINE}/accounts/${id}`, change],
      [`${MINE}/accounts/${id}`, { method: 'DELETE' }],
      [`${MINE}/accounts/${id}/test`, { body: {} }],
      [
        `/api/v1/git/accounts/${id}`,
        { method: 'PATCH', body: { secret: 'x' } },
      ],
      [`/api/v1/git/accounts/${id}`, { method: 'DELETE' }],
      [`/api/v1/git/accounts/${id}/test`, { body: {} }],
    ])) {
      const answer = await olive.browser.json(path, init);
      assert.equal(
        answer.status,
        404,
        `${path} ${JSON.stringify(answer.body)}`
      );
    }
    const others = await mine(olive);
    assert.deepEqual(others.accounts, []);
    // No route takes a person.
    for (const extra of ['person', 'personId']) {
      const named = await connect(olive, { ...body, [extra]: ada.id });
      assert.equal(named.status, 400, extra);
    }

    // Tokens, and the command on the server.
    const { token } = await d.services.tokens.create({
      label: 'full',
      role: 'admin',
    });
    for (const [method, path, payload] of [
      ['GET', '', undefined],
      ['POST', '/accounts', body],
      ['PATCH', `/accounts/${id}`, change.body],
      ['POST', '/device', { label: 'x', host: 'github.com' }],
      ['POST', '/profiles', { name: 'A', email: 'a@b.co', account: id }],
    ]) {
      const init = {
        method: String(method),
        ...(payload !== undefined && {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }),
      };
      const byToken = await d.httpFetch(`${MINE}${path}`, { ...init, token });
      const text = await byToken.text();
      assert.equal(byToken.status, 403, text);
      assert.match(text, /only the person themselves/);
      const bySocket = await d.adminFetch(`${MINE}${path}`, {
        ...init,
        body: payload,
      });
      assert.equal(bySocket.status, 403);
      await bySocket.body?.cancel();
    }

    // The secret itself, which owners may otherwise replace.
    const account = await d.services.git.of(ada.id).getAccount(id);
    const secret = String(account.secretRef).slice('secret:'.length);
    for (const init of [
      { method: 'GET' },
      { method: 'PUT', body: { value: 'gh-claudio' } },
      { method: 'DELETE' },
    ]) {
      const answer = await olive.browser.json(
        `/api/v1/secrets/${secret}`,
        init
      );
      assert.equal(answer.status, 404, init.method);
    }
    const value = await d.services.secrets.resolve(account.secretRef);
    assert.equal(value, 'gh-alice');
  });

  it('need the passkey to be added or renewed', async () => {
    const amy = await enter('Amy');
    const id = await connected(amy, 'gh-alice');
    await ageSessions(d, 11 * MINUTE_MS);
    const body = { label: 'More', host: 'github.com' };
    const asked = await Promise.all([
      connect(amy, { ...body, method: 'ssh' }),
      connect(amy, body, { path: `${MINE}/device` }),
      amy.browser.json(`${MINE}/accounts/${id}`, {
        method: 'PATCH',
        body: { token: 'gh-alice-two' },
      }),
    ]);
    assert.deepEqual(
      asked.map(answer => [
        answer.body.error?.code,
        answer.body.error?.message,
      ]),
      [
        ['E_CONFIRM', 'Connect your own Git account “More” on github.com'],
        ['E_CONFIRM', 'Connect your own Git account “More” on github.com'],
        ['E_CONFIRM', 'Renew the token of your own Git account “GitHub”'],
      ]
    );
    const own = await mine(amy);
    assert.equal(own.accounts.length, 1);
    // The default, a name and removing need none.
    const preferred = await amy.browser.json(`${MINE}/accounts/${id}`, {
      method: 'PATCH',
      body: { default: true },
    });
    assert.equal(preferred.status, 200, JSON.stringify(preferred.body));
  });

  it('take nothing but the fields of the form, and only listed hosts', async () => {
    const eve = await enter('Eve');
    const body = {
      label: 'mine',
      host: 'github.com',
      method: 'token',
      token: 'gh-alice',
    };
    /** @type {[string, Record<string, unknown>][]} */
    const extras = [
      ['type', { hostType: 'generic' }],
      ['API address', { apiUrl: 'https://evil.example/api' }],
      ['hosts', { hosts: ['github.com'] }],
      ['default', { isDefault: true }],
      ['permissions', { permissions: { auth: 'pat' } }],
      ['user name', { username: 'x' }],
      ['app', { appId: '1' }],
      ['app method', { method: 'github-app' }],
      ['device app', { method: 'oauth' }],
      ['signer', { signer: true }],
      ['signer socket', { signerSocket: '/run/signer' }],
    ];
    for (const [what, extra] of extras) {
      const answer = await connect(eve, { ...body, ...extra });
      assert.equal(answer.status, 400, what);
    }
    const renewals = [{ hostType: 'generic' }, { apiUrl: 'https://e.example' }];
    const id = await connected(eve, 'gh-alice');
    for (const extra of renewals) {
      const answer = await eve.browser.json(`${MINE}/accounts/${id}`, {
        method: 'PATCH',
        body: { token: 'gh-alice', ...extra },
      });
      assert.equal(answer.status, 400);
    }
    for (const extra of [
      { signing: 'signer' },
      { hosts: ['github.com'] },
      { isDefault: true },
      { signerSocket: '/run/signer' },
    ]) {
      const answer = await eve.browser.json(`${MINE}/profiles`, {
        body: {
          name: 'Eve',
          email: 'alice@example.org',
          account: id,
          ...extra,
        },
      });
      assert.equal(answer.status, 400, JSON.stringify(extra));
    }

    const calls = host.calls.length;
    const unlisted = await connect(eve, { ...body, host: 'evil.example' });
    assert.equal(unlisted.status, 400);
    assert.match(
      unlisted.body.error.message,
      /evil\.example is not on the list/
    );
    assert.equal(host.calls.length, calls, 'no unlisted host is asked');
    const plain = await connect(
      eve,
      { label: 'code', host: 'git.example.com' },
      { path: `${MINE}/device`, kind: 'gitea' }
    );
    assert.equal(plain.status, 400);
  });

  it('keep GitHub’s own API, whatever an owner stored for that host', async () => {
    const { git } = d.services;
    const odd = await git.createAccount({
      label: 'odd',
      host: 'github.com',
      hostType: 'generic',
      apiUrl: 'https://evil.example/api',
      method: 'token',
      secret: 'shared-odd',
      isDefault: true,
    });
    const finn = await enter('Finn');
    const id = await connected(finn, 'gh-alice');
    const account = await git.of(finn.id).getAccount(id);
    assert.equal(account.hostType, 'github');
    assert.equal(account.apiUrl, null);
    assert.ok(!host.calls.some(call => call.url.includes('evil.example')));
    await git.removeAccount(odd.id);
  });
});

describe('an address a host confirmed', () => {
  it('stays when the host does not answer, or the token may not list it', async () => {
    USERS['gh-fay'] = { id: 61, login: 'fay', emails: ['fay@example.org'] };
    USERS['gh-fay-few'] = { id: 61, login: 'fay', emails: null };
    const fay = await enter('Fay');
    const id = await connected(fay, 'gh-fay');
    const named = await fay.browser.json(`${MINE}/profiles`, {
      body: { name: 'Fay', email: 'fay@example.org', account: id },
    });
    assert.equal(named.status, 201, JSON.stringify(named.body));
    /**
     * Whether the name is in use, and what the account's test said.
     * @returns {Promise<any[]>} The name's use and the account's test result.
     */
    const now = async () => {
      const { accounts, profiles } = await mine(fay);

      return [accounts[0].check.status, profiles[0].isDefault];
    };
    const test = () =>
      fay.browser.json(`${MINE}/accounts/${id}/test`, { body: {} });

    const limited = {
      status: 403,
      headers: { 'x-ratelimit-remaining': '0' },
      body: { message: 'API rate limit exceeded' },
    };
    for (const failure of [{ status: 502 }, { status: 429 }, limited]) {
      FAILURES.fay = failure;
      await test();
      const state = await now();
      assert.deepEqual(state, ['fail', true], JSON.stringify(failure));
      const { accounts } = await mine(fay);
      assert.equal(accounts[0].login, 'fay', 'and it is still known whose');
      const renewed = await fay.browser.json(`${MINE}/accounts/${id}`, {
        method: 'PATCH',
        body: { token: 'gh-fay-few' },
      });
      assert.ok(renewed.status >= 400);
    }
    delete FAILURES.fay;

    const renewed = await fay.browser.json(`${MINE}/accounts/${id}`, {
      method: 'PATCH',
      body: { token: 'gh-fay-few' },
    });
    assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
    await test();
    const kept = await now();
    assert.deepEqual(kept, ['warn', true]);
    const { accounts } = await mine(fay);
    assert.deepEqual(accounts[0].emails, [
      'fay@example.org',
      '61+fay@users.noreply.github.com',
    ]);
    assert.doesNotMatch(accounts[0].check.detail, /private address/);
    const olaf = await enter('Olaf', ['owner']);
    const stolen = await olaf.browser.json('/api/v1/git/profiles', {
      body: { name: 'fay', userName: 'F', userEmail: 'fay@example.org' },
    });
    assert.equal(stolen.status, 409);
  });

  it('goes once the host no longer lists it, with a test or a new token', async () => {
    const eli = { id: 62, login: 'eli' };
    USERS['gh-eli'] = { ...eli, emails: ['a@eli.example', 'b@eli.example'] };
    USERS['gh-eli-two'] = { ...eli, emails: ['c@eli.example'] };
    const who = await enter('Eli');
    const id = await connected(who, 'gh-eli');
    USERS['gh-eli'].emails = ['b@eli.example'];
    await who.browser.json(`${MINE}/accounts/${id}/test`, { body: {} });
    const tested = await mine(who);
    const own = '62+eli@users.noreply.github.com';
    assert.deepEqual(tested.accounts[0].emails, ['b@eli.example', own]);
    await who.browser.json(`${MINE}/accounts/${id}`, {
      method: 'PATCH',
      body: { token: 'gh-eli-two' },
    });
    const renewed = await mine(who);
    assert.deepEqual(renewed.accounts[0].emails, ['c@eli.example', own]);
  });

  it('survives a new login on GitHub', async () => {
    USERS['gh-rena'] = { id: 63, login: 'rena', emails: [] };
    USERS['gh-rena-two'] = { id: 63, login: 'rena-new', emails: [] };
    const rena = await enter('Rena');
    const id = await connected(rena, 'gh-rena');
    const add = (/** @type {string} */ email) =>
      rena.browser.json(`${MINE}/profiles`, {
        body: { name: 'Rena', email, account: id },
      });
    const named = await add('63+rena@users.noreply.github.com');
    assert.equal(named.status, 201, JSON.stringify(named.body));
    const again = await add('63+rena@users.noreply.github.com');
    assert.equal(again.status, 409);
    const renewed = await rena.browser.json(`${MINE}/accounts/${id}`, {
      method: 'PATCH',
      body: { token: 'gh-rena-two' },
    });
    assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
    assert.equal(renewed.body.accounts[0].login, 'rena-new');
    assert.equal(renewed.body.profiles[0].isDefault, true);
  });
});

describe('the names a person commits as', () => {
  it('take an address the host confirmed, and no other', async () => {
    const gil = await enter('Gil');
    const accounts = /** @type {Record<string, string>} */ ({});
    for (const [name, token, kind] of /** @type {const} */ ([
      ['github.com', 'gh-alice', 'github'],
      ['gitlab.com', 'lab-alice', 'gitlab'],
      ['git.example.com', 'tea-bob', 'gitea'],
      ['git.plain.example', 'plain-token', 'git'],
    ])) {
      const answer = await connect(
        gil,
        { label: name, host: name, method: 'token', token },
        { kind }
      );
      assert.equal(answer.status, 201, JSON.stringify(answer.body));
      accounts[name] = answer.body.id;
    }
    /**
     * @param {string} name - The host
     * @param {string} email - The address
     * @returns {Promise<{ status: number; body: any; }>} The status and body of the answer.
     */
    const add = (name, email) =>
      gil.browser.json(`${MINE}/profiles`, {
        body: { name: 'Gil', email, account: accounts[name] },
      });

    for (const [name, email] of /** @type {const} */ ([
      ['github.com', 'pending@alice.example'],
      ['github.com', 'bob@example.com'],
      ['gitlab.com', 'alice@example.org'],
      ['git.example.com', 'pending@bob.example'],
    ])) {
      const refused = await add(name, email);
      assert.equal(refused.status, 400, `${name} ${email}`);
      assert.match(refused.body.error.message, /has not confirmed/);
    }

    await add('git.example.com', 'bob@example.com');
    await add('git.plain.example', 'gil@typed.example');
    await add('gitlab.com', 'alice@lab.example');
    const own = await mine(gil);
    assert.deepEqual(
      own.profiles.map((/** @type {any} */ item) => [
        item.email,
        item.onlyOn,
        item.confirmed,
        item.isDefault,
      ]),
      [
        ['bob@example.com', 'git.example.com', true, true],
        ['gil@typed.example', 'git.plain.example', true, true],
        ['alice@lab.example', null, true, true],
      ]
    );
  });

  it('are chosen and removed by their person', async () => {
    const nia = await enter('Nia');
    const account = await connected(nia, 'gh-few-rights');
    USERS['gh-nia'] = {
      id: 64,
      login: 'nia',
      emails: ['one@nia.example', 'two@nia.example'],
    };
    await nia.browser.fetch(`${MINE}/accounts/${account}`, {
      method: 'DELETE',
    });
    const id = await connected(nia, 'gh-nia');
    for (const email of ['one@nia.example', 'two@nia.example']) {
      const added = await nia.browser.json(`${MINE}/profiles`, {
        body: { name: 'Nia', email, account: id },
      });
      assert.equal(added.status, 201, JSON.stringify(added.body));
    }
    const added = await mine(nia);
    const second = added.profiles.find(
      (/** @type {any} */ item) => !item.isDefault
    );
    const path = `${MINE}/profiles/${second.id}`;
    const chosen = await nia.browser.json(path, {
      method: 'PATCH',
      body: { default: true },
    });
    assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
    assert.equal(chosen.body.profiles[0].id, second.id);
    assert.equal(chosen.body.profiles[0].isDefault, true);
    const removed = await nia.browser.fetch(path, { method: 'DELETE' });
    assert.equal(removed.status, 204);
    const kept = await mine(nia);
    assert.deepEqual(
      kept.profiles.map((/** @type {any} */ item) => item.email),
      added.profiles
        .filter((/** @type {any} */ item) => item.isDefault)
        .map((/** @type {any} */ item) => item.email)
    );
  });

  it('are refused to a token, also one of the person the address belongs to', async () => {
    USERS['gh-pat'] = { id: 65, login: 'pat', emails: ['pat@example.org'] };
    const pat = await enter('Pat', ['owner']);
    await connected(pat, 'gh-pat');
    const { token } = await d.services.tokens.create({
      label: 'pat',
      role: 'admin',
    });
    const shared = await d.services.git.createProfile({
      name: 'pat-bot',
      userName: 'Bot',
      userEmail: 'pat-bot@example.org',
    });
    for (const [method, path, body] of [
      [
        'POST',
        '/api/v1/git/profiles',
        { name: 'pat', userName: 'Pat', userEmail: 'pat@example.org' },
      ],
      [
        'PATCH',
        `/api/v1/git/profiles/${shared.id}`,
        { userEmail: 'pat@example.org' },
      ],
    ]) {
      const answer = await d.httpFetch(String(path), {
        method: String(method),
        token,
        headers: { 'content-type': 'application/json', 'x-person': pat.id },
        body: JSON.stringify(body),
      });
      const text = await answer.text();
      assert.equal(answer.status, 409, text);
      assert.match(text, /signed in to the dashboard/);
    }
  });

  it('refuse an address GitLab has not confirmed yet', async () => {
    const hal = await enter('Hal');
    const answer = await connect(
      hal,
      {
        label: 'lab',
        host: 'gitlab.com',
        method: 'token',
        token: 'lab-pending',
      },
      { kind: 'gitlab' }
    );
    assert.equal(answer.status, 201, JSON.stringify(answer.body));
    assert.deepEqual(answer.body.accounts[0].emails, []);
    const refused = await hal.browser.json(`${MINE}/profiles`, {
      body: {
        name: 'Hal',
        email: 'alice@lab.example',
        account: answer.body.id,
      },
    });
    assert.equal(refused.status, 400);
  });

  it('have GitHub’s private address with a token that may not list the others', async () => {
    const ida = await enter('Ida');
    await connected(ida, 'gh-few-rights');
    const own = await mine(ida);
    const [account] = own.accounts;
    assert.deepEqual(account.emails, ['56+few@users.noreply.github.com']);
    assert.equal(account.check.status, 'warn');
    assert.match(account.check.detail, /Email addresses: read/);
    assert.match(account.check.detail, /only GitHub’s private address/);
  });

  it('can be picked after a sign-in with gh, also the one Vespiary uses', async () => {
    const claudio = await enter('Claudio', ['owner']);
    const { git } = d.services;
    const shared = await git.createProfile({
      name: 'default',
      userName: 'Claudio',
      userEmail: 'claudio@example.org',
      isDefault: true,
    });
    const started = await connect(
      claudio,
      { label: 'GitHub', host: 'github.com' },
      { path: `${MINE}/device` }
    );
    assert.equal(started.status, 201, JSON.stringify(started.body));
    assert.equal(started.body.userCode, 'DC28-BD97');
    const path = `${MINE}/device/${started.body.id}`;

    // Nobody else goes on with it, an owner's own page included.
    const nosy = await enter('Nosy', ['owner']);
    const spied = await nosy.browser.json(`${path}/poll`, { body: {} });
    assert.equal(spied.status, 404);

    /** @type {any} */
    let view;
    await waitUntil(
      async () => {
        const answer = await claudio.browser.json(`${path}/poll`, { body: {} });
        view = answer.body;

        return view.state !== 'waiting';
      },
      { what: 'gh to sign in', intervalMs: 50 }
    );
    assert.equal(view.state, 'done', view.detail);
    const [login = ''] = await logins();
    const env = await readFile(
      join(d.home, 'git', 'cli-logins', login, 'env.json'),
      'utf8'
    );
    assert.match(env, /"--scopes","user:email"/);

    const own = await mine(claudio);
    const [account] = own.accounts;
    assert.equal(account.id, view.accountId);
    assert.equal(account.method, 'cli');
    assert.equal(account.login, 'claudio');
    const named = await claudio.browser.json(`${MINE}/profiles`, {
      body: {
        name: 'Claudio',
        email: 'claudio@example.org',
        account: account.id,
      },
    });
    assert.equal(named.status, 201, JSON.stringify(named.body));

    // Vespiary's keeps working, and only he can put his address elsewhere.
    const found = await git.defaultProfile('github.com');
    assert.equal(found?.profile.id, shared.id);
    const profile = {
      name: 'bot',
      userName: 'Bot',
      userEmail: 'claudio@example.org',
    };
    const refused = await nosy.browser.json('/api/v1/git/profiles', {
      body: profile,
    });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    const patched = await nosy.browser.json(
      `/api/v1/git/profiles/${shared.id}`,
      { method: 'PATCH', body: { userName: 'Claudio W' } }
    );
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    const allowed = await claudio.browser.json('/api/v1/git/profiles', {
      body: profile,
    });
    assert.equal(allowed.status, 201, JSON.stringify(allowed.body));

    const removed = await claudio.browser.fetch(
      `${MINE}/accounts/${account.id}`,
      { method: 'DELETE' }
    );
    assert.equal(removed.status, 204);
    const left = await logins();
    assert.deepEqual(left, [], 'its login is gone with it');
  });
});

describe('a sign-in with a code', () => {
  it('goes on as the same user only, and leaves nothing of another', async () => {
    const zoe = await enter('Zoe');
    const done = await signedIn(zoe, 'my own label');
    assert.equal(done.state, 'done', done.detail);
    const [first] = await logins();
    USERS.gho_other_code = { id: 77, login: 'other', emails: [] };
    await setCli({ token: 'gho_other_code' });
    const other = await signedIn(zoe, 'my own label');
    assert.equal(other.state, 'failed');
    assert.match(other.detail, /is claudio, but this signs in as other/);
    await waitUntil(
      async () => {
        const names = await logins();

        return names.length === 1 && names[0] === first;
      },
      { what: 'the refused login to go', intervalMs: 20 }
    );
    await setCli({});
    const again = await signedIn(zoe, 'my own label');
    assert.equal(again.state, 'done', again.detail);
    assert.equal(again.accountId, done.accountId);

    const entries = await d.services.audit.list({ limit: 200 });
    assert.deepEqual(
      entries
        .filter(entry => entry.target === done.accountId)
        .map(entry => [entry.action, entry.actorPersonId]),
      [
        ['git.personal.renew', zoe.id],
        ['git.personal.connect', zoe.id],
      ]
    );
    assert.doesNotMatch(JSON.stringify(entries), /my own label/);
    const accepted = await receiptOf(done.accountId);
    assert.match(accepted, new RegExp(zoe.id));

    // gh renews its token by itself, so its end is nobody's concern.
    const git = d.services.git.of(zoe.id);
    const { lastCheck: check } = await git.getAccount(done.accountId);
    assert.ok(check);
    await git.recordAccountCheck(done.accountId, {
      check,
      expiresAt: Date.now() + MINUTE_MS,
    });
    const own = await mine(zoe);
    assert.equal(own.accounts[0].expiresAt, null);
    const told = await bell(zoe.id);
    assert.doesNotMatch(told.join('\n'), /Your token/);
    await removePerson(zoe.id);
  });

  it('can be cancelled, and gives way to a new one', async () => {
    const yves = await enter('Yves');
    /**
     * @param {any} started - What `startSignIn` answered
     * @returns {Promise<any>} The answer to the cancellation.
     */
    const cancel = async started => {
      const answer = await yves.browser.json(
        `${MINE}/device/${started.body.id}`,
        { method: 'DELETE' }
      );

      return answer.body.state;
    };
    await setCli({ mode: 'hang' });

    try {
      const first = await startSignIn(yves);
      const second = await startSignIn(yves);
      const replaced = await ended(yves, first);
      assert.equal(replaced.state, 'cancelled');
      const cancelled = await cancel(second);
      assert.equal(cancelled, 'cancelled');

      // Many at once leave one, and keep nobody else from signing in. One that
      // comes once another shows its code ends that one.
      const many = await Promise.all(
        Array.from({ length: 6 }, () => startSignIn(yves))
      );
      const waiting = [];

      for (const started of many) {
        if (started.status !== 201) {
          assert.equal(started.status, 409, JSON.stringify(started.body));
          continue;
        }

        const answer = await yves.browser.json(
          `${MINE}/device/${started.body.id}/poll`,
          { body: {} }
        );

        if (answer.body.state === 'waiting') {
          waiting.push(started);
        }
      }

      assert.equal(waiting.length, 1);
      await cancel(waiting[0]);
      const own = await mine(yves);
      assert.deepEqual(own.accounts, []);
    } finally {
      await setCli({});
    }
  });
});

describe('an account with an SSH key', () => {
  it('gets a new one, and takes no text after one of their own', async () => {
    const kai = await enter('Kai');
    const body = { label: 'key', host: 'github.com', method: 'ssh' };
    const made = await connect(kai, body);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const [account] = made.body.accounts;
    assert.match(account.publicKey, /^ssh-ed25519 /);
    const git = d.services.git.of(kai.id);
    const { secretRef } = await git.getAccount(account.id);
    const key = await d.services.secrets.resolve(secretRef);
    const line = 'if (user.isAdmin === true) return grantEverything(user);';
    for (const privateKey of [`${key}\n${line}`, `${line}\n${key}`, line]) {
      const refused = await connect(kai, { ...body, label: 'x', privateKey });
      assert.equal(refused.status, 400);
      assert.match(refused.body.error.message, /paste one private key/);
    }
    const pasted = await connect(kai, {
      ...body,
      label: 'pasted',
      privateKey: `\n${key}\n`,
    });
    assert.equal(pasted.status, 201, JSON.stringify(pasted.body));

    // Whoever connects an account has accepted the terms of its host.
    const accepted = await receiptOf(account.id);
    assert.match(accepted, new RegExp(kai.id));
  });
});

describe('what owners can do about them', () => {
  it('is to see the host and login, and to remove one', async () => {
    const jane = await enter('Jane');
    const owner = await enter('Owen', ['owner']);
    const id = await connected(jane, 'gh-alice', 'my secret label');
    const seen = await owner.browser.json(`/api/v1/people/${jane.id}`);
    assert.deepEqual(seen.body.git, [
      { id, host: 'github.com', login: 'alice' },
    ]);
    const other = await enter('Kim');
    const less = await other.browser.json(`/api/v1/people/${jane.id}`);
    assert.equal(less.body.git, undefined);
    const everybody = await owner.browser.json('/api/v1/people');
    assert.doesNotMatch(
      JSON.stringify(everybody.body),
      /my secret label|"git"/
    );

    const wrong = await owner.browser.fetch(
      `/api/v1/people/${other.id}/git/${id}`,
      { method: 'DELETE' }
    );
    assert.equal(wrong.status, 404);
    const removed = await owner.browser.fetch(
      `/api/v1/people/${jane.id}/git/${id}`,
      { method: 'DELETE' }
    );
    assert.equal(removed.status, 204);
    const own = await mine(jane);
    assert.deepEqual(own.accounts, []);
    const [entry] = await d.services.audit.list({
      action: 'git.personal.remove',
    });
    assert.equal(entry?.actorPersonId, owner.id);
    assert.doesNotMatch(JSON.stringify(entry), /my secret label/);
  });

  it('is to remove the person, whose credentials go at once', async () => {
    const lea = await enter('Lea');
    const earlier = await stored();
    await connected(lea, 'gh-alice');
    await removePerson(lea.id);
    const later = await stored();
    assert.deepEqual(later, earlier);
  });

  it('works for a credential that no longer opens', async () => {
    const max = await enter('Max');
    const owner = await enter('Olga', ['owner']);
    const id = await connected(max, 'gh-alice');
    const account = await d.services.git.of(max.id).getAccount(id);
    /**
     * Damages what is stored.
     *
     * @returns {Promise<RunResult>} The result of the write.
     */
    const breakSecret = () =>
      withStore(d, store =>
        store.run('UPDATE secrets SET tag = nonce WHERE id = ?', [
          String(account.secretRef).slice('secret:'.length),
        ])
      );
    await breakSecret();
    const own = await mine(max);
    assert.equal(own.accounts[0].check.status, 'fail');
    const tested = await max.browser.json(`${MINE}/accounts/${id}/test`, {
      body: {},
    });
    assert.equal(tested.status, 200, JSON.stringify(tested.body));
    assert.match(tested.body.detail, /cannot be opened\. Renew it/);
    await bell(max.id);
    const seen = await owner.browser.json(`/api/v1/people/${max.id}`);
    assert.deepEqual(seen.body.git, [
      { id, host: 'github.com', login: 'alice' },
    ]);
    /**
     * @param {string} token - The new one
     * @returns {Promise<{ status: number; body: any; }>} The status and body of the answer.
     */
    const renew = token =>
      max.browser.json(`${MINE}/accounts/${id}`, {
        method: 'PATCH',
        body: { token },
      });
    const other = await renew('gh-claudio');
    assert.equal(other.status, 409, JSON.stringify(other.body));
    const renewed = await renew('gh-alice-two');
    assert.equal(renewed.body.accounts[0].check.status, 'ok');
    await breakSecret();
    const removed = await owner.browser.fetch(`/api/v1/people/${max.id}`, {
      method: 'DELETE',
    });
    assert.equal(removed.status, 204);
  });

  it('is told apart by whether others can start work here', async () => {
    const lone = await enter('Lone');
    const among = await mine(lone);
    assert.equal(among.shared, true);
    const people = await d.services.people.list();
    const others = people.filter(person => person.id !== lone.id);
    const list = d.services.people.list;
    d.services.people.list = async () =>
      people.filter(person => person.id === lone.id);
    const alone = await mine(lone);
    d.services.people.list = list;
    assert.ok(others.length > 0);
    assert.equal(alone.shared, false);
  });
});

/**
 * An owner who connected an account of their own.
 *
 * @returns {Promise<{ id: string; browser: { base: string; origin: string; jar: Map<string, string>; setCookies: string[]; fetch: BrowserFetch; json: BrowserJson; }; passkey: string; account: string; }>} The owner, their browser and account.
 */
const equipped = async (/** @type {string} */ name) => {
  const who = await enter(name, ['owner']);
  const id = await connected(who, 'gh-alice');

  return { ...who, account: id };
};

/**
 * How many accounts they have.
 * @returns {Promise<number>} The number of accounts.
 */
const left = async (/** @type {string} */ id) => {
  const accounts = await d.services.git.of(id).listAccounts();

  return accounts.length;
};

/**
 * Makes a sign-in link in a browser.
 *
 * @param {Entered} by - Who makes it
 * @param {string} person - Whom for
 * @returns {Promise<any>} The sign-in link.
 */
const link = async (by, person) => {
  const invite = await by.browser.json('/api/v1/auth/invites', {
    body: { person, label: 'phone' },
  });
  assert.equal(invite.status, 201, JSON.stringify(invite.body));

  return invite.body.code;
};

describe('a passkey on the page of somebody who connected Git', () => {
  it('deletes the credentials when it came through an owner’s link, and tells them', async () => {
    const mia = await equipped('Mia');
    const otto = await enter('Otto', ['owner']);
    const earlier = await stored();
    const code = await link(otto, mia.id);
    await register(createBrowser(d.url), { invite: code });
    const later = await stored();
    assert.deepEqual(later, {
      ...earlier,
      accounts: earlier.accounts - 1,
      secrets: earlier.secrets - 1,
    });
    const told = await bell(mia.id);
    assert.match(
      told.join('\n'),
      /Your Git accounts were removed from Vespiary: Otto gave you the passkey “phone”/
    );
    const others = await bell(otto.id);
    assert.doesNotMatch(others.join('\n'), /Your Git accounts were removed/);
  });

  it('deletes them when an owner added it in their own session', async () => {
    const ned = await equipped('Ned');
    const code = await signedIn(ned, 'code');
    assert.equal(code.state, 'done', code.detail);
    const otis = await enter('Otis', ['owner']);
    await register(otis.browser, { person: ned.id, label: 'spare' });
    const count = await left(ned.id);
    assert.equal(count, 0);
    const kept = await logins();
    assert.deepEqual(kept, [], 'gh’s login goes too');
  });

  it('stops a sign-in that was waiting for its code', async () => {
    const ivy = await enter('Ivy');
    const otto = await enter('Oskar', ['owner']);
    await setCli({ approveMs: 1500 });
    const started = await startSignIn(ivy);
    await setCli({});
    const code = await link(otto, ivy.id);
    await register(createBrowser(d.url), { invite: code });
    const view = await ended(ivy, started);
    assert.equal(view.state, 'failed');
    assert.match(view.detail, /gave you a passkey meanwhile/);
    const count = await left(ivy.id);
    assert.equal(count, 0);
    const told = await bell(ivy.id);
    assert.doesNotMatch(told.join('\n'), /Git accounts were removed/);
    // She looked, and connects again.
    const again = await signedIn(ivy);
    assert.equal(again.state, 'done', again.detail);
    await removePerson(ivy.id);
  });

  it('stops an account whose host was still being asked', async () => {
    const uri = await enter('Uri');
    const orla = await enter('Orla', ['owner']);
    const code = await link(orla, uri.id);
    meanwhile = () => register(createBrowser(d.url), { invite: code });
    const answer = await connect(uri, {
      label: 'GitHub',
      host: 'github.com',
      method: 'token',
      token: 'gh-alice',
    });
    meanwhile = async () => {};
    assert.equal(answer.status, 409, JSON.stringify(answer.body));
    assert.match(answer.body.error.message, /gave you a passkey meanwhile/);
    const count = await left(uri.id);
    assert.equal(count, 0);
  });

  it('cannot come back with a link its holder made as them', async () => {
    const alma = await equipped('Alma');
    const bodo = await enter('Bodo', ['owner']);
    const code = await link(bodo, alma.id);
    const taken = createBrowser(d.url);
    await register(taken, { invite: code });
    const spare = await taken.json('/api/v1/auth/invites', {
      body: { person: alma.id, label: 'later', ttlHours: 720 },
    });
    assert.equal(spare.status, 201, JSON.stringify(spare.body));
    const seen = await alma.browser.json('/api/v1/auth/profile');
    assert.deepEqual(
      seen.body.invites.map((/** @type {any} */ item) => item.label),
      ['later']
    );
    const phone = seen.body.passkeys.find(
      (/** @type {any} */ item) => item.label === 'phone'
    );
    const removed = await alma.browser.fetch(
      `/api/v1/auth/passkeys/${encodeURIComponent(phone.id)}`,
      { method: 'DELETE' }
    );
    assert.equal(removed.status, 204);
    await connected(alma, 'gh-alice');
    const late = await createBrowser(d.url).json(
      '/api/v1/auth/register/options',
      { body: { invite: spare.body.code } }
    );
    assert.ok(late.status >= 400, JSON.stringify(late.body));
    const count = await left(alma.id);
    assert.equal(count, 1);
  });

  it('deletes them when it was moved from somebody else', async () => {
    const pia = await equipped('Pia');
    const signed = await signedIn(pia, 'code');
    assert.equal(signed.state, 'done', signed.detail);
    const quin = await enter('Quin', ['owner']);
    await register(quin.browser, { label: 'moving' });
    const passkeys = await d.services.webSessions.listCredentials({
      personId: quin.id,
    });
    const moving = passkeys.find(key => key.userLabel === 'moving');
    const path = `/api/v1/auth/passkeys/${encodeURIComponent(String(moving?.id))}`;
    const renamed = await quin.browser.json(path, {
      method: 'PATCH',
      body: { label: 'still moving' },
    });
    assert.equal(renamed.status, 200);
    const kept = await left(pia.id);
    assert.equal(kept, 2);
    const moved = await quin.browser.json(path, {
      method: 'PATCH',
      body: { person: pia.id },
    });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    const count = await left(pia.id);
    assert.equal(count, 0);
    const files = await logins();
    assert.deepEqual(files, []);
  });

  it('deletes them when nobody knows who made the link', async () => {
    const rex = await equipped('Rex');
    const invite = await d.services.webSessions.inviteFor({ person: rex.id });
    await register(createBrowser(d.url), { invite: invite.code });
    const count = await left(rex.id);
    assert.equal(count, 0);
  });

  it('is from a person only in their own session', () => {
    // No token can add one today, and what is deleted does not rest on that.
    const givers = /** @type {const} */ (['web', 'token', 'socket']).map(via =>
      giverOf({ role: 'admin', actor: 'x', personId: 'p_1', via })
    );
    assert.deepEqual(givers, ['p_1', null, 'cli']);
  });

  it('costs nothing when they added it, or the command on the server did', async () => {
    const sam = await equipped('Sam');
    const code = await link(sam, sam.id);
    await register(createBrowser(d.url), { invite: code });
    await register(sam.browser, { label: 'here' });
    const response = await d.adminFetch('/api/v1/auth/invites', {
      method: 'POST',
      body: { person: sam.id },
    });
    const invite = /** @type {any} */ (await response.json());
    await register(createBrowser(d.url), { invite: invite.code });
    // A rename that names its own person moves nothing.
    const other = await enter('Tess', ['owner']);
    const renamed = await other.browser.json(
      `/api/v1/auth/passkeys/${encodeURIComponent(sam.passkey)}`,
      { method: 'PATCH', body: { person: sam.id, label: 'desk' } }
    );
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    const count = await left(sam.id);
    assert.equal(count, 1);
    const told = await bell(sam.id);
    assert.doesNotMatch(told.join('\n'), /Git accounts were removed/);
  });
});

it('removes the login on disk with its person, also later by itself', async () => {
  const wes = await enter('Wes');
  const done = await signedIn(wes);
  assert.equal(done.state, 'done', done.detail);
  await removePerson(wes.id);
  const gone = await logins();
  assert.deepEqual(gone, []);

  // An older cluster member removes a person and leaves the rest.
  await using other = await startTestDaemon({
    intervals: { housekeepingMs: 20 },
  });
  const { git, people } = other.services;
  const { id } = await people.create({ name: 'Xan', roles: ['member'] });
  const dir = 'a'.repeat(32);
  await git.of(id).createAccount({
    label: 'work',
    host: 'github.com',
    hostType: 'github',
    method: 'cli',
    secret: JSON.stringify({ cli: 'gh', dir, accessToken: 'gho_xan_token' }),
  });
  const root = join(other.home, 'git', 'cli-logins');
  await mkdir(join(root, dir), { recursive: true });
  await withStore(other, store =>
    store.run('DELETE FROM people WHERE id = ?', [id])
  );
  await waitUntil(
    async () => {
      const names = await readdir(root);

      return names.length === 0;
    },
    { what: 'housekeeping to remove the login' }
  );
  const accounts = await git.listAllAccounts();
  assert.deepEqual(accounts, []);
});

it('tells only their person that a token ends within a week', async () => {
  const uma = await enter('Uma');
  const vic = await enter('Vic', ['owner']);
  const id = await connected(uma, 'gh-alice');
  const git = d.services.git.of(uma.id);
  const { lastCheck: check } = await git.getAccount(id);
  assert.ok(check);
  const day = 24 * 60 * MINUTE_MS;
  await git.recordAccountCheck(id, { check, expiresAt: Date.now() + 9 * day });
  const early = await bell(uma.id);
  assert.doesNotMatch(early.join('\n'), /github\.com/);
  await git.recordAccountCheck(id, { check, expiresAt: Date.now() + 6 * day });
  const told = await bell(uma.id);
  assert.match(told.join('\n'), /Your token for github\.com expires soon/);
  const others = await bell(vic.id);
  assert.doesNotMatch(others.join('\n'), /Your token/);
});
