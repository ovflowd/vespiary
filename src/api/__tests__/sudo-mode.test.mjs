import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { text as readText } from 'node:stream/consumers';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { MINUTE_MS } from '#core/constants.mjs';
import { proposeChecks } from '#git/check-proposal.mjs';
import { landingDecision } from '#git/queue/landing-decision.mjs';
import { readLane, saveLane } from '#git/queue/state.mjs';
import { localItem } from '#services/check-results.mjs';
import { listMark } from '#services/check-steps.mjs';
import { allowToken } from '#test/allow-token.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { ageSessions, withStore } from '#test/sessions.mjs';

import { createAuthenticator } from '../auth/__tests__/fixtures/authenticator.mjs';
import { createBrowser } from '../auth/__tests__/fixtures/browser.mjs';

/** @import { IncomingMessage } from 'node:http' */
/** @import { Entry } from '#git/queue/merge.mjs' */
/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { SoftAuthenticator } from '../auth/__tests__/fixtures/authenticator.mjs' */
/** @import { TestBrowser } from '../auth/__tests__/fixtures/browser.mjs' */

/** @typedef {{ status: number, body: any }} Answer */
/** @typedef {{ route: string, sentence?: string | RegExp, path?: string, body?: unknown, terms?: string, token?: boolean, person?: boolean, elsewhere?: RegExp, landing?: boolean, tokenLands?: boolean, unseen?: boolean, inPerson?: boolean }} Case */

/** @type {TestDaemon} */
let d;
/** The first owner, who sets the instance up. */
const olive = { passkey: createAuthenticator(), id: '' };
/** A second owner, whose passkey is not Olive's. */
const nora = { passkey: createAuthenticator(), id: '' };
/** @type {TestBrowser} */
let browser;
/** A token from before tokens belonged to somebody. */
let adminToken = '';
/** One of Olive's, with everything an owner can do. */
let ownToken = '';
/** The ids of the two. */
const tokenIds = { admin: '', own: '' };

/**
 * Lets one of them act again where these tests call from, as its person does
 * on the dashboard: the guard holds a token that was refused many times in a
 * minute, which these tests do.
 *
 * @param {string} tokenId - The token
 * @returns {Promise<void>}
 */
const allowAgain = tokenId =>
  d.services.tokenGuard.allow({
    tokenId,
    address: '127.0.0.1',
    by: olive.id,
  });

/**
 * Registers a passkey, which signs the browser in.
 *
 * @param {TestBrowser} target - The browser
 * @param {SoftAuthenticator} passkey - The passkey
 * @param {Record<string, unknown>} body - What allows it
 * @returns {Promise<Answer>} The answer
 */
const register = async (target, passkey, body) => {
  const begun = await target.json('/api/v1/auth/register/options', { body });
  assert.equal(begun.status, 200, JSON.stringify(begun.body));
  const response = passkey.register(begun.body.options, target.origin);

  return target.json('/api/v1/auth/register/verify', {
    body: { ceremonyId: begun.body.ceremonyId, response },
  });
};

/**
 * Signs a browser in with a passkey.
 *
 * @param {TestBrowser} target - The browser
 * @param {SoftAuthenticator} passkey - The passkey
 * @returns {Promise<void>}
 */
const signIn = async (target, passkey) => {
  const begun = await target.json('/api/v1/auth/login/options', { body: {} });
  const response = passkey.assert(begun.body.options, target.origin);
  const answer = await target.json('/api/v1/auth/login/verify', {
    body: { ceremonyId: begun.body.ceremonyId, response },
  });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
};

/**
 * Confirms with a passkey in a session, as the dashboard's prompt does.
 *
 * @param {TestBrowser} target - The browser
 * @param {SoftAuthenticator} passkey - The passkey
 * @returns {Promise<Answer>} The answer
 */
const confirm = async (target, passkey) => {
  const begun = await target.json('/api/v1/auth/login/options', {
    body: { confirm: true },
  });
  assert.equal(begun.status, 200, JSON.stringify(begun.body));
  const response = passkey.assert(begun.body.options, target.origin);

  return target.json('/api/v1/auth/login/verify', {
    body: { ceremonyId: begun.body.ceremonyId, response, confirm: true },
  });
};

/**
 * Makes every session's last confirmation this old.
 *
 * @param {number} ms - Its age
 * @returns {Promise<void>}
 */
const age = ms => ageSessions(d, ms);

/**
 * Stores a section as a newer version might have left it.
 *
 * @param {string} section - The section
 * @param {Record<string, unknown>} fields - What it saved, on top of the
 * defaults
 * @returns {Promise<void>}
 */
const storeUnreadable = async (section, fields) => {
  const { settings } = d.services;
  const defaults = Object.entries(settings.defaults());
  const value = Object.fromEntries(defaults)[section];
  await withStore(d, store =>
    store.run(
      `INSERT INTO settings (key, value, version, updated_at) VALUES (?, ?, 7, 1)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      [section, JSON.stringify({ ...value, ...fields })]
    )
  );
  settings.invalidate();
};

/** Tables the daemon itself writes to while nothing is asked of it. */
const VOLATILE = new Set([
  'nodes',
  'samples',
  'web_sessions',
  'leases',
  // Counts audit entries, the guard's reports included. Their rows are compared.
  'audit_counter',
  // What the token guard saw, refused requests included, saved on a timer.
  'token_activity',
  'token_sources',
  // What it refused and told, each from a refusal that changed nothing else.
  'token_holds',
  'token_marks',
]);

/**
 * Everything the database holds, to prove that a refusal changed nothing.
 *
 * @returns {Promise<Record<string, unknown[]>>} The rows by table
 */
const snapshot = () =>
  withStore(d, async store => {
    const tables = await store.all(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'"
    );
    /** @type {Record<string, unknown[]>} */
    const rows = {};

    for (const { name } of tables) {
      if (!VOLATILE.has(name)) {
        const all = await store.all(`SELECT * FROM "${name}"`);
        // The guard reports a refused request, and tells the owners of it.
        rows[name] = all.filter(
          row =>
            row.action !== 'token.guard' &&
            !String(row.data).includes('"kind":"token.')
        );
      }
    }

    return rows;
  });

/**
 * Calls the API with a full-power token.
 *
 * @param {string} method - HTTP method
 * @param {string} path - Path below /api/v1
 * @param {unknown} [body] - The JSON body
 * @returns {Promise<Answer>} The answer
 */
const byToken = (method, path, body) =>
  withToken(adminToken, method, path, body);

/**
 * Calls the API with a token.
 *
 * @param {string} token - The token
 * @param {string} method - HTTP method
 * @param {string} path - Path below /api/v1
 * @param {unknown} [body] - The JSON body
 * @returns {Promise<Answer>} The answer
 */
const withToken = async (token, method, path, body) => {
  const response = await d.httpFetch(`/api/v1${path}`, {
    method,
    token,
    ...(body !== undefined && {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  const text = await response.text();
  const json = (response.headers.get('content-type') ?? '').includes('json');

  return {
    status: response.status,
    body: json && text ? JSON.parse(text) : text,
  };
};

/**
 * Calls the API with a token from another address of this machine, where
 * nobody allowed one, and whose requests count apart from the other tests'.
 *
 * @param {string} token - The token
 * @param {string} method - HTTP method
 * @param {string} path - Path below /api/v1
 * @param {unknown} [body] - The JSON body
 * @returns {Promise<Answer>} The answer
 */
const fromElsewhere = async (token, method, path, body) => {
  const { promise, resolve, reject } = Promise.withResolvers();
  const sent = httpRequest(
    `${d.url}/api/v1${path}`,
    {
      method,
      localAddress: '127.0.0.2',
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
    },
    resolve
  );

  sent.on('error', reject);
  sent.end(body === undefined ? undefined : JSON.stringify(body));

  const response = /** @type {IncomingMessage} */ (await promise);
  const answer = await readText(response);
  const json = response.headers['content-type']?.includes('json');

  return {
    status: Number(response.statusCode),
    body: json && answer ? JSON.parse(answer) : answer,
  };
};

/**
 * Sends a request over the socket.
 *
 * @param {string} method - HTTP method
 * @param {string} path - Path below /api/v1
 * @param {unknown} [body] - The JSON body
 * @returns {Promise<Answer>} The status, and the answer as text
 */
const bySocket = async (method, path, body) => {
  const response = await d.adminFetch(`/api/v1${path}`, { method, body });
  const text = await response.text();

  return { status: response.status, body: text };
};

/**
 * Asserts an answer asks for the passkey, with this sentence.
 *
 * @param {Answer} answer - The answer
 * @param {string | RegExp} [sentence] - What it must say would happen
 * @returns {void}
 */
const asks = (answer, sentence) => {
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.equal(
    answer.body.error.code,
    'E_CONFIRM',
    JSON.stringify(answer.body)
  );

  if (typeof sentence === 'string') {
    assert.equal(answer.body.error.message, sentence);
  } else if (sentence) {
    assert.match(answer.body.error.message, sentence);
  }
};

/**
 * Whether an answer asks for the passkey.
 *
 * @param {Answer} answer - The answer
 * @returns {boolean} True when it does
 */
const isAsking = answer => answer.body?.error?.code === 'E_CONFIRM';

/**
 * How a token and the CLI on the server are refused a landing: with where to do
 * it, never with a prompt.
 */
const NO_LANDING =
  /^(Land the tested work|Let the merge queue|Record the landing).*: this needs your passkey\. Do it |^Only an owner, or an admin or developer of the project, can approve landing, on the dashboard with a passkey\.$/;

/**
 * Asserts an answer refuses a landing by the rule of landings. Many at once
 * are each skipped with it.
 *
 * @param {Answer} answer - The answer
 * @param {string} route - The route, for the message
 * @returns {void}
 */
const refusesLanding = (answer, route) => {
  const text = `${route}: ${JSON.stringify(answer.body)}`;

  if (answer.body.skipped) {
    assert.deepEqual(answer.body.decided, [], text);
    const skipped = /** @type {{ id: string, reason: string }[]} */ (
      answer.body.skipped
    );
    // One id of the cases names no approval at all.
    const found = skipped.filter(one => one.id !== 'a_missing');
    assert.ok(found.length > 0, text);
    for (const one of found) {
      assert.match(one.reason, NO_LANDING, text);
    }

    return;
  }

  assert.equal(answer.status, 403, text);
  assert.equal(answer.body.error.code, 'E_FORBIDDEN', text);
  assert.match(answer.body.error.message, NO_LANDING, text);
};

before(async () => {
  d = await startTestDaemon({ modules: routeModules() });
  browser = createBrowser(d.url);
  const code = await d.services.webSessions.createSetupCode();
  const first = await register(browser, olive.passkey, {
    label: 'laptop',
    setupCode: code?.code,
    person: { name: 'Olive' },
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const person = await d.services.people.get('Olive');
  olive.id = person.id;

  const other = await d.services.people.create({
    name: 'Nora',
    roles: ['owner'],
  });
  nora.id = other.id;
  const invite = await d.services.webSessions.inviteFor({ person: 'Nora' });
  const second = await register(createBrowser(d.url), nora.passkey, {
    label: 'phone',
    invite: invite.code,
  });
  assert.equal(second.status, 201, JSON.stringify(second.body));

  const token = await d.services.tokens.create({ label: 'old', role: 'admin' });
  adminToken = token.token;
  const own = await d.services.tokens.createFor({
    personId: olive.id,
    label: 'own',
    permissions: ['owner'],
  });
  ownToken = own.token;
  Object.assign(tokenIds, { admin: token.id, own: own.id });
  // As once their person allowed them here: what these tests ask of a token is
  // what it may do, not whether the token guard knows it yet.
  await withStore(d, async store => {
    await allowToken(store, token.id);
    await allowToken(store, own.id);
  });
  await seed();
});

after(() => d.stop());

/** Ids of what the cases change, by name. */
const ids = /** @type {Record<string, string>} */ ({});

/** The option of a landing decision that lands. */
const LAND = 'Land tested commit';

/** The option of a proposal that adds its checks. */
const ADD = 'Add checks';

/**
 * A reviewed job whose checks passed, waiting for somebody to let it land on
 * a branch of its own project.
 *
 * @param {string} title - The job's title
 * @returns {Promise<{ job: string, decision: string }>} The job, and the
 * decision that lands it
 */
const testedCandidate = async title => {
  const { ctx } = d.daemon;
  const { projects, queue } = d.services;
  const project = await projects.create({
    name: title.toLowerCase().replaceAll(' ', '-'),
    sourceKind: 'git',
    source: 'https://example.test/owner/demo.git',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: { mergeQueue: { enabled: true } },
  });
  const job = await queue.enqueue(
    { project: project.id, title, prompt: 'Do it.' },
    { by: 'token:script' }
  );
  const stored = await readLane(ctx, project);
  /** @type {Entry} */
  const entry = {
    id: job.id,
    head: 'a'.repeat(40),
    candidate: 'b'.repeat(40),
    checkedHead: 'b'.repeat(40),
    checkedBase: 'c'.repeat(40),
    base: 'c'.repeat(40),
    reviewedAt: Date.now(),
    review: 'review',
    priority: 0,
    depends: [],
    state: 'needs decision',
    requester: 'token:script',
    author: 'token:script',
  };
  const lane = { ...stored, entries: [entry] };
  await landingDecision(ctx, lane, entry);
  await saveLane(ctx, stored, lane);

  return { job: job.id, decision: entry.decisionRef ?? '' };
};

/**
 * Adds what the cases change.
 *
 * @returns {Promise<void>}
 */
const seed = async () => {
  const { people, projects, git, secrets, approvals, tokens } = d.services;
  ({ id: ids.old } = await tokens.create({ label: 'ci', role: 'admin' }));
  ({ id: ids.seen } = await tokens.create({ label: 'seen', role: 'node' }));
  await withStore(d, store =>
    allowToken(store, String(ids.seen), '192.0.2.77')
  );
  ({ id: ids.narrow } = await tokens.createFor({
    personId: olive.id,
    label: 'narrow',
    permissions: [],
  }));
  await withStore(d, store =>
    store.run('UPDATE api_tokens SET retired = 1 WHERE id = ?', [ids.old])
  );
  const bob = await people.create({ name: 'Bob', roles: ['member'] });
  const web = await projects.create({
    name: 'web',
    sourceKind: 'git',
    source: 'https://github.com/example/web.git',
    defaultBranch: 'main',
  });
  const reviewers = await d.services.groups.create({
    name: 'Reviewers',
    permissions: ['approve'],
  });
  const rita = await people.create({
    name: 'Rita',
    groups: [
      { group: 'read', projects: null },
      { group: reviewers.id, projects: [web.id] },
    ],
  });
  const stepped = await projects.create({
    name: 'stepped',
    sourceKind: 'git',
    source: 'https://github.com/example/stepped.git',
    providerOverrides: { mergeQueue: { checks: [['npm', 'test']] } },
  });
  const listed = await projects.create({
    name: 'listed',
    sourceKind: 'git',
    source: 'https://github.com/example/listed.git',
    providerOverrides: /** @type {any} */ (listing()),
  });
  // A question about one of its checks waits: ten trials of it were right.
  const asked = await projects.create({
    name: 'asked',
    sourceKind: 'git',
    source: 'https://github.com/example/asked.git',
    providerOverrides: {
      mergeQueue: {
        checks: [
          ['npm', 'test'],
          ['npm', 'run', 'lint'],
        ],
      },
      land: { enabled: true, approvalMode: 'per-entry' },
    },
  });
  await d.services.kv.set('checks.asked', asked.id, {
    [NPM_TEST_ID]: { ms: 60_000 },
  });
  for (let i = 0; i < 10; i++) {
    await d.services.checkHistory.notePlan(asked.id, {
      entry: `w${i}`,
      sha: String(i),
      branch: 'main',
      folder: '',
      left: [
        {
          name: 'npm test',
          items: [NPM_TEST_ID],
          run: ['npm', 'test'],
          estimated: true,
          trial: true,
          end: 'held',
        },
      ],
    });
  }
  await mkdir(join(d.home, 'folder'));
  const pinned = await projects.create({
    name: 'pinned',
    sourceKind: 'git',
    source: 'https://github.com/example/pinned.git',
    providerOverrides: { rules: { countOwnApprovals: false } },
  });
  const local = await projects.create({
    name: 'local',
    sourceKind: 'path',
    source: join(d.home, 'folder'),
  });
  const account = await git.createAccount(
    /** @type {any} */ ({
      label: 'Work',
      host: 'git.example.com',
      hostType: 'gitlab',
      method: 'token',
      secret: 'not-a-real-token',
    })
  );
  // A plain Git host: nothing is asked of it, and no CLI signs in there.
  const plain = /** @type {any} */ ({
    label: 'Own',
    host: 'git.example.net',
    hostType: 'generic',
    method: 'token',
    secret: 'not-a-real-token',
  });
  await git.createAccount(plain);
  const own = await git.of(olive.id).createAccount(plain);
  const profile = await git.createProfile(
    /** @type {any} */ ({
      name: 'Work',
      userName: 'Olive',
      userEmail: 'olive@example.com',
      signing: 'none',
    })
  );
  const signing = await git.createProfile(
    /** @type {any} */ ({
      name: 'Signing',
      userName: 'Olive',
      userEmail: 'olive@example.com',
      signing: 'ssh',
      publicKey: 'ssh-ed25519 AAAA',
      secret: 'not-a-real-key',
    })
  );
  const secret = await secrets.create({ label: 'npm', value: 'hidden' });
  const pool = await d.services.runners.addPool(
    /** @type {any} */ ({
      node: d.daemon.ctx.nodeId,
      kind: 'claude',
      name: 'build',
      instances: 1,
      secret: 'pool-secret',
    })
  );
  await d.services.settings.update('messaging', {
    channels: [
      { id: 'telegram', platform: 'telegram', secrets: { botToken: 'x' } },
      { id: 'whatsapp', platform: 'whatsapp' },
    ],
  });
  const server = await approvals.create(
    {
      kind: 'mcp-server',
      summary: 'Allow MCP server github? Review it.',
      detail: { revision: 'r', server: { name: 'github' } },
      requestedBy: 'catalog',
    },
    { system: true }
  );
  const gate = await approvals.create({
    kind: 'gate.owner',
    summary: `Vespiary administration: ${ADMINISTRATION}`,
    detail: { command: ADMINISTRATION },
    requestedBy: 'token:orchestrator',
  });
  const upgrade = await approvals.create(
    {
      kind: 'updates.system',
      summary: 'Upgrade 2 packages',
      requestedBy: 'cli',
    },
    { system: true }
  );
  const rule = await approvals.saveRule(
    { id: olive.id, via: 'web' },
    {
      kind: 'reviewer-failed',
      projectIds: [web.id],
      maxRounds: 2,
      expiresAt: Date.UTC(2099, 0, 1),
    }
  );
  const escalation = await approvals.create(
    { kind: 'approval', summary: 'Stuck', requestedBy: 'review-autopilot' },
    { system: true }
  );
  const checks = await proposeChecks(
    d.daemon.ctx,
    web,
    {
      commands: [
        ['npm', 'test'],
        ['npm', 'run', 'lint'],
      ],
      setup: 'npm ci',
      source: 'AGENTS.md:12',
    },
    { by: 'token:job' }
  );
  const login = await testedCandidate('Fix the login');
  const logout = await testedCandidate('Fix the logout');
  Object.assign(ids, {
    rule: rule.id,
    escalation: escalation.ref,
    checks: checks.ref,
    job: login.job,
    landing: login.decision,
    landingToo: logout.decision,
    bob: bob.id,
    rita: rita.id,
    reviewers: reviewers.id,
    web: web.id,
    stepped: stepped.id,
    listed: listed.id,
    asked: asked.id,
    pinned: pinned.id,
    local: local.id,
    account: account.id,
    own: own.id,
    profile: profile.id,
    signing: signing.id,
    secret: secret.id,
    gitSecret: String(account.secretRef).replace(/^secret:/, ''),
    pool: pool.id,
    server: server.ref,
    gate: gate.ref,
    upgrade: upgrade.ref,
  });
};

/** What every token hears of who the people are and how they sign in. */
const NO_TOKEN = /no token can change people, groups or how somebody signs in/;

/** What a token hears of what is a person's alone. */
const ALONE = /only the person themselves can do this/;

/** What the orchestrator asks to run, as the gate files it. */
const ADMINISTRATION = 'vespiary people add Eve --role owner';

/** An MCP server as the catalog takes it. */
const SERVER = {
  name: 'github',
  description: 'Issues',
  publisher: 'example',
  version: '1.0.0',
  tags: [],
  global: true,
  projects: {},
  jobs: {},
  tools: [{ name: 'search', description: 'Searches' }],
  transport: 'http',
  url: 'https://mcp.example.com/',
};

const CHECKSUM = 'a'.repeat(64);

/**
 * One request for every way each route of the list is used, with the sentence
 * the prompt must show. `token` says whether a full-power token may do it.
 *
 * @returns {Case[]} The cases
 */
const cases = () => [
  // Who may do what.
  {
    route: 'POST /api/v1/people',
    body: { name: 'Carl', roles: ['owner'] },
    sentence: 'Add Carl as an owner',
  },
  {
    route: 'POST /api/v1/people',
    body: { name: 'Carl' },
    sentence: 'Add Carl as a member',
  },
  {
    route: 'POST /api/v1/people',
    body: {
      name: 'Eve',
      roles: ['observer'],
      permissions: { actions: ['approve'] },
    },
    sentence:
      'Add Eve as an observer who may decide approvals in every project',
  },
  {
    route: 'POST /api/v1/people',
    body: {
      name: 'Frank',
      groups: [
        { group: 'read', projects: null },
        { group: 'reviewers', projects: ['web'] },
      ],
    },
    sentence:
      'Add Frank, who may talk to the orchestrator in every project (group “Read”) and decide approvals in web (group “Reviewers”)',
  },
  {
    route: 'POST /api/v1/people',
    body: { name: 'Gina', groups: [{ group: 'owner', projects: null }] },
    sentence: 'Add Gina as an owner',
  },
  {
    route: 'POST /api/v1/people',
    body: { name: 'Hal', groups: [] },
    sentence: 'Add Hal, who may do nothing',
  },
  {
    route: 'PATCH /api/v1/people/:id',
    path: `/people/${ids.bob}`,
    body: { roles: ['owner'] },
    sentence: 'Make Bob an owner',
  },
  {
    route: 'PATCH /api/v1/people/:id',
    path: `/people/${ids.bob}`,
    body: { permissions: { actions: ['ask', 'approve'], projects: ['web'] } },
    sentence: 'Let Bob talk to the orchestrator and decide approvals in web',
  },
  // Rita reads everything already, and approves in web.
  {
    route: 'PATCH /api/v1/people/:id',
    path: `/people/${ids.rita}`,
    body: {
      groups: [
        { group: 'Read', projects: null },
        { group: 'Reviewers', projects: ['web', 'local'] },
      ],
    },
    sentence: 'Let Rita decide approvals in local (group “Reviewers”)',
  },
  {
    route: 'PATCH /api/v1/people/:id',
    path: `/people/${ids.rita}`,
    body: { groups: [{ group: 'owner', projects: null }] },
    sentence: 'Make Rita an owner',
  },
  {
    route: 'PATCH /api/v1/people/:id',
    path: `/people/${ids.rita}`,
    body: { roles: ['member'] },
    sentence: 'Make Rita a member',
  },
  {
    route: 'PUT /api/v1/people/:id/groups',
    path: `/people/${ids.rita}/groups`,
    body: { project: null, groups: ['owner'] },
    sentence: 'Make Rita an owner',
  },
  {
    route: 'POST /api/v1/groups',
    body: { name: 'Runners', permissions: ['queue', 'ask', 'ask'] },
    sentence:
      'Make the group “Runners”, whose members may talk to the orchestrator and change the queue',
  },
  {
    route: 'POST /api/v1/groups',
    body: { name: 'Guests', permissions: [] },
    sentence: 'Make the group “Guests”, whose members may only look',
  },
  {
    route: 'PATCH /api/v1/groups/:id',
    path: `/groups/${ids.reviewers}`,
    body: { permissions: ['approve', 'queue'] },
    sentence: 'Let Rita change the queue (group “Reviewers”)',
  },
  // Ways in, and what speaks in one's name.
  {
    route: 'POST /api/v1/people/:id/link-code',
    path: `/people/${ids.bob}/link-code`,
    body: {},
    sentence: 'Make a code that connects a chat account to Bob',
  },
  {
    route: 'POST /api/v1/auth/invites',
    path: '/auth/invites',
    body: { person: 'Bob' },
    sentence: 'Make a sign-in link for Bob',
  },
  {
    route: 'POST /api/v1/auth/invites',
    path: '/auth/invites',
    body: { person: { name: 'Dora', roles: ['owner'] } },
    sentence: 'Add Dora as an owner and make a sign-in link for them',
  },
  {
    route: 'POST /api/v1/auth/invites',
    path: '/auth/invites',
    body: { person: { name: 'Ida' } },
    sentence: 'Add Ida as a member and make a sign-in link for them',
  },
  {
    route: 'POST /api/v1/auth/setup-code',
    path: '/auth/setup-code',
    body: {},
    sentence: 'Make the code that sets up the first owner',
  },
  {
    route: 'POST /api/v1/auth/register/options',
    path: '/auth/register/options',
    body: { label: 'tablet', person: 'Olive' },
    sentence: 'Add a passkey for Olive',
  },
  {
    route: 'PATCH /api/v1/auth/passkeys/:id',
    path: `/auth/passkeys/${encodeURIComponent(nora.passkey.id)}`,
    body: { person: 'Bob' },
    sentence: 'Move the passkey “phone” from Nora to Bob',
  },
  {
    route: 'POST /api/v1/git/accounts',
    path: '/git/accounts',
    terms: 'github',
    body: {
      label: 'Home',
      host: 'github.com',
      method: 'token',
      secret: 'not-a-real-token',
    },
    sentence: 'Add the Git account “Home” on github.com',
    elsewhere:
      /under Integrations: https:\/\/hive\.example\/#\/integrations\/git$/,
  },
  {
    route: 'PATCH /api/v1/git/accounts/:id',
    path: `/git/accounts/${ids.account}`,
    body: { secret: 'another-token' },
    sentence: 'Replace the credential of the Git account “Work”',
  },
  {
    route: 'PUT /api/v1/git/mappings/:project/tokens/:use',
    path: '/git/mappings/web/tokens/git',
    terms: 'github',
    body: { secret: 'not-a-real-token' },
    sentence: 'Store a token on github.com for the project “web” only',
  },
  {
    route: 'DELETE /api/v1/git/mappings/:project/tokens/:use',
    path: '/git/mappings/web/tokens/git',
    sentence: 'Remove the token of the project “web”',
  },
  {
    route: 'PUT /api/v1/git/mappings/:project/projects-account',
    path: '/git/mappings/web/projects-account',
    body: { account: null },
    sentence: 'Read the GitHub Projects of “web” with its own Git account',
  },
  {
    route: 'PATCH /api/v1/git/accounts/:id/permissions',
    path: `/git/accounts/${ids.account}/permissions`,
    body: { token: 'another-token', selection: { code: 'read' } },
    sentence: 'Replace the credential of the Git account “Work”',
  },
  {
    route: 'POST /api/v1/git/device',
    path: '/git/device',
    terms: 'github',
    body: { label: 'Home', host: 'github.com', clientId: 'abc' },
    sentence: 'Add the Git account “Home” on github.com',
  },
  {
    route: 'POST /api/v1/git/device',
    path: '/git/device',
    terms: 'github',
    body: {
      label: 'Work',
      host: 'github.com',
      clientId: 'abc',
      accountId: ids.account,
    },
    sentence: 'Replace the credential of the Git account “Work”',
  },
  {
    route: 'POST /api/v1/git/hosts/oauth',
    path: '/git/hosts/oauth',
    terms: 'gitea',
    body: {
      baseUrl: 'https://git.example.org',
      label: 'Club',
      clientId: 'abc',
      selection: { code: 'read' },
    },
    sentence: 'Add the Git account “Club” on git.example.org',
  },
  {
    route: 'POST /api/v1/notifications/push',
    body: {},
    sentence:
      'Turn on browser notifications that continue after your sign-in expires',
    elsewhere: ALONE,
  },
  // The same for oneself, which only a session of one's own can.
  {
    route: 'POST /api/v1/auth/profile/git/accounts',
    terms: 'github',
    body: { label: 'Mine', host: 'github.com', method: 'ssh' },
    sentence: 'Connect your own Git account “Mine” on github.com',
    elsewhere: ALONE,
  },
  {
    route: 'POST /api/v1/auth/profile/git/device',
    terms: 'git',
    body: { label: 'Mine', host: 'git.example.net' },
    sentence: 'Connect your own Git account “Mine” on git.example.net',
    elsewhere: ALONE,
  },
  {
    route: 'POST /api/v1/auth/profile/git/links',
    body: { host: 'git.example.net' },
    sentence: 'Link your account on git.example.net to yourself',
    elsewhere: ALONE,
  },
  {
    route: 'PATCH /api/v1/auth/profile/git/accounts/:id',
    path: `/auth/profile/git/accounts/${ids.own}`,
    body: { token: 'another-token' },
    sentence: 'Renew the token of your own Git account “Own”',
    elsewhere: ALONE,
  },
  {
    route: 'POST /api/v1/git/profiles',
    path: '/git/profiles',
    body: {
      name: 'Home',
      userName: 'Olive',
      userEmail: 'olive@example.com',
      signing: 'ssh',
      generate: true,
    },
    sentence: 'Add a signing key to the Git profile “Home”',
  },
  {
    route: 'PATCH /api/v1/git/profiles/:id',
    path: `/git/profiles/${ids.profile}`,
    body: { signing: 'ssh', generate: true },
    sentence: 'Add a signing key to the Git profile “Work”',
  },
  // Another key for a profile that signs already.
  ...['privateKey', 'publicKey'].map(field => ({
    route: 'PATCH /api/v1/git/profiles/:id',
    path: `/git/profiles/${ids.signing}`,
    body: { [field]: 'ssh-ed25519 AAAA' },
    sentence: 'Add a signing key to the Git profile “Signing”',
  })),
  // Tokens and MCP clients.
  {
    route: 'POST /api/v1/tokens',
    body: { label: 'home-assistant', permissions: ['approve'] },
    sentence: 'Make a token for “home-assistant” that may decide approvals',
  },
  {
    route: 'PATCH /api/v1/tokens/:id',
    path: `/tokens/${ids.narrow}`,
    body: { access: ['queue:write'] },
    sentence:
      'Change the token “narrow” to one that may change Queue; reads Queue',
  },
  {
    route: 'POST /api/v1/tokens/:id/convert',
    path: `/tokens/${ids.old}/convert`,
    body: {},
    sentence:
      'Turn the old token “ci” into one that acts as you and has full access and may approve landings, but cannot give rights or make tokens',
  },
  {
    route: 'POST /api/v1/tokens/:id/allow',
    path: `/tokens/${ids.seen}/allow`,
    body: { address: '192.0.2.77' },
    sentence: 'Let the token “seen” act from 192.0.2.77',
    inPerson: true,
  },
  // Landing, which the CLI on the server is refused too.
  {
    route: 'POST /api/v1/merge-queue',
    body: { action: 'grant', id: ids.web, base: 'main', hours: 8 },
    sentence: `Let the merge queue of ${ids.web} land on main without asking for 8 hours`,
    landing: true,
  },
  {
    route: 'POST /api/v1/merge-queue',
    body: { action: 'approve', id: ids.job, base: 'main' },
    sentence: `Land the tested work of ${ids.job} on main`,
    landing: true,
    tokenLands: true,
  },
  {
    route: 'POST /api/v1/merge-queue',
    body: {
      action: 'reconcile',
      id: ids.job,
      base: 'main',
      candidate: 'b'.repeat(40),
      outcome: 'landed',
    },
    sentence: `Record the landing of ${ids.job} on main as landed`,
    landing: true,
  },
  {
    route: 'POST /api/v1/approvals/bulk-decide',
    path: '/approvals/bulk-decide',
    body: {
      action: 'choose',
      ids: [ids.landing, ids.landingToo, 'a_missing'],
      option: LAND,
    },
    sentence: 'Land the tested work of 2 decisions',
    landing: true,
    tokenLands: true,
  },
  {
    route: 'POST /api/v1/approvals/bulk-decide',
    path: '/approvals/bulk-decide',
    body: {
      action: 'review',
      ids: [ids.escalation],
      reviewChoice: 'land',
    },
    sentence: 'Accept the open findings of 1 review',
  },
  {
    route: 'POST /api/v1/approvals/:ref/approve',
    path: `/approvals/${ids.escalation}/approve`,
    body: { reviewChoice: 'land' },
    sentence: `Accept the open findings of a review (${ids.escalation})`,
    person: true,
  },
  {
    route: 'POST /api/v1/approvals/:ref/choose',
    path: `/approvals/${ids.landing}/choose`,
    body: { option: LAND },
    sentence: `Land the tested work of the decision ${ids.landing}`,
    landing: true,
    tokenLands: true,
  },
  // Commands that every later job has to pass.
  {
    route: 'POST /api/v1/approvals/:ref/choose',
    path: `/approvals/${ids.checks}/choose`,
    body: { option: ADD },
    sentence:
      'Run “npm test” and “npm run lint” before every commit in web, and “npm ci” before every job',
    elsewhere: new RegExp(
      `under Approvals: https://hive\\.example/approvals/${ids.checks}$`
    ),
  },
  // Approvals only owners may give.
  {
    route: 'POST /api/v1/approvals/:ref/approve',
    path: `/approvals/${ids.server}/approve`,
    body: {},
    sentence: 'Allow the MCP server “github”',
    elsewhere: new RegExp(
      `under Approvals: https://hive\\.example/approvals/${ids.server}$`
    ),
    person: true,
  },
  {
    route: 'POST /api/v1/approvals/:ref/approve',
    path: `/approvals/${ids.gate}/approve`,
    body: {},
    sentence: `Let an agent go ahead with “${ADMINISTRATION}”`,
    person: true,
  },
  {
    route: 'POST /api/v1/approvals/bulk-approve',
    path: '/approvals/bulk-approve',
    body: { ids: [ids.server, ids.upgrade] },
    sentence: 'Approve 2 requests at once',
  },
  {
    route: 'POST /api/v1/standing-approvals',
    body: {
      kind: 'round-limit',
      projectIds: [ids.web],
      maxRounds: 3,
      expiresAt: Date.UTC(2099, 0, 1),
    },
    sentence:
      'Let reviews in web go on for up to 3 rounds without asking, until 2099-01-01',
  },
  {
    route: 'POST /api/v1/standing-approvals/:ref',
    path: `/standing-approvals/${ids.rule}`,
    body: {
      kind: 'reviewer-failed',
      projectIds: [ids.web],
      maxRounds: 9,
      expiresAt: Date.UTC(2099, 0, 1),
    },
    sentence:
      'Let reviews in web go on for up to 9 rounds without asking, until 2099-01-01',
  },
  // Commands and protections.
  {
    route: 'PATCH /api/v1/settings/:section',
    path: '/settings/providers',
    body: { claude: { command: '/tmp/claude' } },
    sentence: 'Change the command that starts Claude Code',
    token: true,
  },
  {
    route: 'PUT /api/v1/settings/:section',
    path: '/settings/security',
    body: { gate: { enabled: false } },
    sentence: 'Change Gate: Enabled in Security',
    token: true,
  },
  {
    route: 'PATCH /api/v1/settings',
    path: '/settings',
    body: {
      instance: { name: 'hive' },
      mergeQueue: { checks: [['npm', 'test']] },
    },
    sentence: 'Change Checks in Merge queue',
    token: true,
  },
  {
    route: 'POST /api/v1/secrets',
    body: { label: 'deploy', value: 'x' },
    sentence: 'Store the secret “deploy”',
    token: true,
  },
  {
    route: 'PUT /api/v1/secrets/:id',
    path: `/secrets/${ids.secret}`,
    body: { value: 'y' },
    sentence: 'Replace the secret “npm”',
    token: true,
  },
  {
    // Only a Git account's or profile's secret asks: it speaks for somebody.
    route: 'DELETE /api/v1/secrets/:id',
    path: `/secrets/${ids.gitSecret}`,
    sentence: /^Delete the secret “/,
  },
  {
    route: 'POST /api/v1/projects',
    body: { name: 'home', sourceKind: 'path', source: d.home },
    sentence: new RegExp('^Let jobs run in the folder '),
    token: true,
  },
  {
    route: 'PATCH /api/v1/projects/:id',
    path: `/projects/${ids.web}`,
    body: { providerOverrides: { mergeQueue: { enabled: true } } },
    sentence: 'Change Merge queue: Enabled in the project web',
    token: true,
  },
  {
    route: 'PATCH /api/v1/projects/:id',
    path: `/projects/${ids.web}`,
    body: {
      providerOverrides: { mergeQueue: { firstFixModel: 'claude:other' } },
    },
    sentence: 'Change Merge queue: First fix model in the project web',
    token: true,
  },
  {
    route: 'PATCH /api/v1/projects/:id',
    path: `/projects/${ids.web}`,
    body: { defaultBranch: 'next' },
    sentence: 'Change Default branch in the project web',
    token: true,
  },
  {
    route: 'DELETE /api/v1/projects/:id',
    path: `/projects/${ids.pinned}`,
    sentence:
      'Delete the project pinned, which has a landing approval rule of its own',
  },
  {
    route: 'PUT /api/v1/projects/:id/check-steps',
    path: `/projects/${ids.stepped}/check-steps`,
    body: { mode: 'needed' },
    sentence: /in the project stepped/,
    token: true,
  },
  // Leaving a check out of work that lands without a person, by every way to
  // write the list: a passkey on the dashboard only.
  {
    route: 'PUT /api/v1/projects/:id/check-steps',
    path: `/projects/${ids.listed}/check-steps`,
    body: { alone: { [NPM_TEST_ID]: true } },
    sentence: `${UNSEEN}listed`,
    unseen: true,
  },
  {
    route: 'POST /api/v1/projects/:id/check-steps/answer',
    path: `/projects/${ids.asked}/check-steps/answer`,
    body: { check: NPM_TEST_ID, leaveOut: true },
    sentence: 'Skip npm test when it cannot matter, in the project asked',
    // Refused to the CLI on the server too.
    unseen: true,
  },
  {
    route: 'PATCH /api/v1/projects/:id',
    path: `/projects/${ids.listed}`,
    body: { providerOverrides: listing(true) },
    sentence: `${UNSEEN}listed`,
    unseen: true,
  },
  {
    route: 'POST /api/v1/projects',
    body: {
      name: 'born',
      sourceKind: 'git',
      source: 'https://github.com/example/born.git',
      providerOverrides: listing(true),
    },
    sentence: new RegExp(
      `^${UNSEEN.replaceAll(/[()]/g, '\\$&')}born and add the project born `
    ),
    unseen: true,
  },
  {
    route: 'PUT /api/v1/projects/:id/orchestrator-approval',
    path: `/projects/${ids.web}/orchestrator-approval`,
    body: { on: true },
    sentence: /Waiting jobs that qualify will land at once$/,
  },
  // It runs right before the checks, so it can switch one off.
  {
    route: 'PATCH /api/v1/projects/:id',
    path: `/projects/${ids.web}`,
    body: { setupCommand: 'npm ci' },
    sentence: 'Change Setup command in the project web',
    token: true,
  },
  {
    route: 'POST /api/v1/projects',
    body: {
      name: 'tools',
      sourceKind: 'git',
      source: 'https://github.com/example/tools.git',
      setupCommand: 'npm ci',
    },
    sentence: 'Add the project tools with its own Setup command',
    token: true,
  },
  {
    route: 'POST /api/v1/projects/import',
    body: {
      account: ids.account,
      repo: 'https://git.example.com/example/api.git',
      name: 'api',
      setupCommand: 'npm ci',
    },
    sentence: 'Add the project api with its own Setup command',
    token: true,
  },
  {
    route: 'POST /api/v1/mcp-servers',
    body: { action: 'save', server: SERVER },
    terms: 'mcp',
    sentence: 'Install the MCP server “github”',
    token: true,
  },
  {
    route: 'POST /api/v1/mcp-servers',
    body: { action: 'hub', hub: { name: 'acme', url: 'offline' } },
    sentence: 'Trust the catalog “acme”',
    token: true,
  },
  {
    route: 'POST /api/v1/mcp-servers',
    body: { action: 'install', hub: 'acme', name: 'lint', checksum: CHECKSUM },
    terms: 'mcp',
    sentence: 'Install “lint” from the catalog “acme”',
    token: true,
  },
  {
    route: 'POST /api/v1/mcp-servers',
    body: {
      action: 'scope',
      hub: 'acme',
      name: 'lint',
      checksum: CHECKSUM,
      global: true,
    },
    sentence: 'Change where the skill “lint” is used',
    token: true,
  },
  {
    route: 'POST /api/v1/mcp-servers',
    body: { action: 'import', name: 'acme', bundle: '{}' },
    sentence: 'Replace the content of the catalog “acme”',
    token: true,
  },
  {
    route: 'PUT /api/v1/providers/:id/acp',
    path: '/providers/claude/acp',
    body: { enabled: true },
    sentence: 'Run Claude Code jobs through the ACP adapter',
    token: true,
  },
  {
    route: 'POST /api/v1/providers/:id/acp/conform',
    path: '/providers/claude/acp/conform',
    body: { check: 'answers' },
    sentence: 'Check the ACP adapter for real with an account’s login',
    token: true,
  },
  {
    route: 'POST /api/v1/models/pull',
    terms: 'ollama',
    body: { runtime: 'ollama', model: 'qwen3:8b' },
    sentence: 'Download the model “qwen3:8b”',
    token: true,
  },
  {
    route: 'POST /api/v1/nodes/join-tokens',
    body: { name: 'worker-2' },
    sentence: 'Let a new machine join as worker-2',
    token: true,
  },
  {
    route: 'PUT /api/v1/nodes/:id/limits',
    path: `/nodes/${d.daemon.ctx.nodeId}/limits`,
    body: { jobs: 1 },
    sentence: /^Change the job and memory limits of the node \S+$/,
  },
  {
    route: 'PATCH /api/v1/nodes/:id/labels',
    path: `/nodes/${d.daemon.ctx.nodeId}/labels`,
    body: { labels: ['gpu'] },
    sentence: /^Change the labels of the node \S+$/,
    token: true,
  },
  {
    route: 'PATCH /api/v1/nodes/:id/forward',
    path: `/nodes/${d.daemon.ctx.nodeId}/forward`,
    body: {
      forward: {
        host: '203.0.113.7',
        port: 22,
        user: 'me',
        hostKey: 'ssh-ed25519 AAAA',
      },
    },
    sentence: /^Connect to the node \S+ at me@203\.0\.113\.7$/,
    token: true,
  },
  {
    route: 'POST /api/v1/runners',
    terms: 'claude',
    body: {
      node: d.daemon.ctx.nodeId,
      kind: 'claude',
      name: 'night',
      instances: 1,
      secret: 's',
    },
    sentence: 'Add the runner pool “night”',
    token: true,
  },
  {
    route: 'PATCH /api/v1/runners/:pool',
    path: `/runners/${ids.pool}`,
    body: { instances: 2 },
    sentence: 'Change the runner pool “build”',
    token: true,
  },
  {
    route: 'PUT /api/v1/runners/:pool/secret',
    path: `/runners/${ids.pool}/secret`,
    body: { secret: 'z' },
    sentence: 'Replace the secret of the runner pool “build”',
    token: true,
  },
  {
    route: 'POST /api/v1/runners/:pool/pair',
    path: `/runners/${ids.pool}/pair`,
    body: {},
    sentence: 'Pair a device with the runner pool “build”',
    token: true,
  },
  {
    route: 'POST /api/v1/runners/:pool/login',
    path: `/runners/${ids.pool}/login`,
    body: {},
    sentence: 'Sign the runner pool “build” in',
    token: true,
  },
  {
    route: 'POST /api/v1/messaging/channels',
    terms: 'telegram',
    body: {
      platform: 'telegram',
      id: 'mirror',
      options: { apiRoot: 'https://telegram.example.com' },
    },
    sentence:
      'Connect the chat channel “mirror” to https://telegram.example.com',
    token: true,
  },
  {
    route: 'PATCH /api/v1/messaging/channels/:id',
    path: '/messaging/channels/telegram',
    body: {
      options: { apiRoot: 'https://telegram.example.com' },
      secrets: { botToken: 'y' },
    },
    sentence:
      'Connect the chat channel “telegram” to https://telegram.example.com',
    inPerson: true,
  },
  {
    route: 'POST /api/v1/messaging/channels/:id/pair',
    path: '/messaging/channels/whatsapp/pair',
    body: {},
    sentence: 'Link a WhatsApp phone to “whatsapp”',
    token: true,
  },
  // Updates.
  {
    route: 'POST /api/v1/updates/cluster',
    path: '/updates/cluster',
    body: { action: 'start' },
    sentence: /^Update (1 node|\d+ nodes) to /,
    token: true,
  },
  {
    route: 'POST /api/v1/updates/apply',
    path: '/updates/apply',
    body: { target: 'system:packages', confirm: 'system:packages' },
    sentence: /^Update the system packages of /,
    token: true,
  },
  {
    route: 'POST /api/v1/approvals/:ref/approve',
    path: `/approvals/${ids.upgrade}/approve`,
    body: {},
    sentence: `Approve the system upgrade ${ids.upgrade}`,
    token: true,
  },
  // Backups.
  {
    route: 'GET /api/v1/backup',
    sentence: 'Download a backup with all data',
    token: true,
  },
  {
    route: 'GET /api/v1/backups/:id/file',
    path: '/backups/x/file',
    sentence: 'Download a backup with all data',
    token: true,
  },
  {
    route: 'POST /api/v1/backups/key/show',
    sentence: 'Show the key that opens every backup',
    token: true,
  },
  {
    route: 'POST /api/v1/backups/key/change',
    sentence: 'Change the backup key',
    token: false,
  },
  {
    route: 'POST /api/v1/backups/upload',
    sentence: 'Upload a backup to restore',
    token: false,
    elsewhere: /only an owner signed in to the dashboard/,
  },
  {
    route: 'POST /api/v1/backups/:id/restore/credentials',
    path: '/backups/x/restore/credentials',
    sentence: 'Read which credentials of this backup a restore could keep',
    token: false,
    elsewhere: /only an owner signed in to the dashboard/,
  },
  {
    route: 'POST /api/v1/backups/:id/restore',
    path: '/backups/x/restore',
    sentence: 'Restart Vespiary and replace its database with this backup',
    token: false,
    elsewhere: /only an owner signed in to the dashboard/,
  },
];

/**
 * Reviews the terms of a service in a browser's session, as adding it asks.
 *
 * @param {TestBrowser} target - The browser
 * @param {string | undefined} kind - The service, if the request needs one
 * @returns {Promise<Record<string, unknown> | undefined>} The review
 */
const reviewed = async (target, kind) => {
  if (!kind) {
    return undefined;
  }

  const answer = await target.json('/api/v1/integrations/terms/challenge', {
    body: { kind },
  });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const { challengeId, termsVersion } = answer.body;

  return { accepted: true, challengeId, termsVersion };
};

/**
 * Sends a case's request as a caller, with fresh terms where it needs them.
 *
 * @param {Case} item - The case
 * @param {(method: string, path: string, body?: unknown) => Promise<Answer>} call
 * - The caller
 * @param {unknown} [terms] - A review of the terms already asked for
 * @returns {Promise<Answer>} The answer
 */
const send = (item, call, terms) => {
  const [method = '', url = ''] = item.route.split(' ');
  const body = terms
    ? { .../** @type {object} */ (item.body), ...terms }
    : item.body;

  return call(method, item.path ?? url.replace('/api/v1', ''), body);
};

/**
 * A caller that uses a browser's session.
 *
 * @param {TestBrowser} target - The browser
 * @returns {(method: string, path: string, body?: unknown) => Promise<Answer>}
 * The caller
 */
const inBrowser = target => async (method, path, body) => {
  const response = await target.fetch(`/api/v1${path}`, { method, body });
  const text = await response.text();
  const json = (response.headers.get('content-type') ?? '').includes('json');

  return {
    status: response.status,
    body: json && text ? JSON.parse(text) : text,
  };
};

/** The check of the projects whose lists the cases change, and its id. */
const NPM_TEST = ['npm', 'test'];
const NPM_TEST_ID = localItem(NPM_TEST);

/** @param {boolean} [skipAlone] - Whether it may be left out unseen
 * @returns {Record<string, unknown>} A project's overrides that list it */
const listing = skipAlone => ({
  mergeQueue: { checks: [NPM_TEST] },
  checkSteps: {
    steps: [
      { name: 'unit', command: NPM_TEST, run: 'when-it-matters', skipAlone },
    ],
  },
});

/** What is asked before a check is left out of work nobody looks at. */
const UNSEEN =
  'Let the check “unit” (“npm test”) be left out of work that lands without a person in the project ';

/**
 * What a token is told for a case it may not do: that no token may, for who
 * the people are and how they sign in, else where to do it.
 *
 * @param {Case} item - The case
 * @returns {RegExp} What the refusal says
 */
const refusedWith = item => {
  const [method = '', url] = item.route.split(' ');
  const marked = d.daemon.server.routes.some(
    route => route.url === url && route.method.includes(method) && route.noToken
  );

  if (marked || item.inPerson) {
    return NO_TOKEN;
  }

  return (
    item.elsewhere ??
    /: this needs your passkey\. Do it on the dashboard, under \w+: https:\/\/hive\.example\/(#\/|approvals\/)\w/
  );
};

/**
 * Whether a case is a landing itself, takes a project's landing rule away,
 * adds checks or lets one be left out unseen, which even the CLI on the server
 * may not do.
 *
 * @param {Case} item - The case
 * @returns {boolean} True for one
 */
const lands = item =>
  item.route === 'POST /api/v1/merge-queue' ||
  item.route === 'DELETE /api/v1/projects/:id' ||
  item.route === 'PUT /api/v1/projects/:id/orchestrator-approval' ||
  [LAND, ADD].includes(/** @type {any} */ (item.body)?.option) ||
  Boolean(item.unseen);

/**
 * The command that approves landing a tested candidate of `testedCandidate`.
 *
 * @param {string} id - The job
 * @returns {Record<string, string>} The body
 */
const approveLanding = id => ({
  action: 'approve',
  id,
  base: 'main',
  expected: 'c'.repeat(40),
  candidate: 'b'.repeat(40),
});

for (const enabled of [true, false]) {
  it(`checks passkey enforcement for managed App enableCiWrite=${enabled}`, async () => {
    const { git } = d.services;
    const account = await git.createAccount({
      label: `CI App ${enabled}`,
      host: 'github.com',
      hostType: 'github',
      method: 'github-app',
      appId: '123',
      secret: 'fake-app-key',
    });
    const initial = enabled ? 'read' : 'write';
    await git.updateAccount(
      account.id,
      {},
      {
        revision: 0,
        state: {
          baseUrl: 'https://github.com',
          auth: 'app',
          selection: { ci: initial },
          inspection: {
            login: 'example',
            scopes: null,
            expiresAt: null,
            verifiedAt: 0,
            repositories: null,
            organizations: null,
            grants: [],
          },
          requestedAt: null,
          needs: {},
        },
      }
    );
    const path = `/git/accounts/${account.id}/permissions`;
    const body = { enableCiWrite: enabled };
    const call = inBrowser(browser);
    await age(11 * MINUTE_MS);
    const stale = await call('PATCH', path, body);
    if (enabled) {
      asks(stale, 'Allow CI write for the Git account “CI App true”');
      const tokenAttempt = await withToken(ownToken, 'PATCH', path, body);
      assert.equal(tokenAttempt.status, 403, JSON.stringify(tokenAttempt.body));
      assert.equal(tokenAttempt.body.error.code, 'E_FORBIDDEN');
      const unchanged = await git.getAccount(account.id);
      assert.equal(unchanged.connection?.selection.ci, 'read');
      const confirmation = await confirm(browser, olive.passkey);
      assert.equal(confirmation.status, 200);
      const fresh = await call('PATCH', path, body);
      assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
    } else {
      assert.equal(stale.status, 200, JSON.stringify(stale.body));
    }
    const saved = await git.getAccount(account.id);
    assert.equal(saved.connection?.selection.ci, enabled ? 'write' : 'read');
  });
}

describe('sudo mode: actions on the list', () => {
  it('has a case for every route that names a line', () => {
    const tried = new Set(cases().map(item => item.route));
    const named = d.daemon.server.routes.flatMap(({ method, url, sensitive }) =>
      sensitive
        ? method.filter(one => one !== 'HEAD').map(one => `${one} ${url}`)
        : []
    );
    // The code of a phone to link needs a live channel: `routes.test.mjs` of
    // messaging.
    tried.add('GET /api/v1/messaging/channels/:id/qr');
    assert.deepEqual(
      named.filter(route => !tried.has(route)),
      []
    );
    assert.ok(named.length > 35, `only ${named.length} routes name a line`);
  });

  it('are refused without a fresh confirmation, saying what would happen, before anything has', async () => {
    /** @type {string[]} */
    const wrong = [];

    for (const item of cases()) {
      const terms = await reviewed(browser, item.terms);
      await age(11 * MINUTE_MS);
      const earlier = await snapshot();
      const answer = await send(item, inBrowser(browser), terms);

      try {
        asks(answer, item.sentence);
      } catch (error) {
        const { message } = /** @type {Error} */ (error);

        wrong.push(`${item.route} ${JSON.stringify(item.body)}: ${message}`);
      }

      const later = await snapshot();
      assert.deepEqual(later, earlier, `${item.route} changed something`);
    }

    assert.deepEqual(wrong, []);
  });

  it('are refused to a full-power token with where to do them, but for commands, updates and backups', async () => {
    await d.services.settings.update('instance', {
      publicUrl: 'https://hive.example/',
    });

    for (const item of cases()) {
      // One that is nobody's, and an owner's own, which may answer what
      // `approval-answers.test.mjs` and `token-landing.test.mjs` show.
      const tokens =
        item.person || item.tokenLands ? [adminToken] : [adminToken, ownToken];

      for (const token of tokens) {
        const earlier = await snapshot();
        const answer = await send(item, (method, path, body) =>
          withToken(token, method, path, body)
        );
        const text = JSON.stringify(answer.body);

        if (item.token) {
          assert.doesNotMatch(text, /E_CONFIRM|needs your passkey/, item.route);
          continue;
        }

        if (item.landing) {
          refusesLanding(answer, item.route);
        } else {
          assert.equal(answer.status, 403, `${item.route}: ${text}`);
          assert.equal(answer.body.error.code, 'E_FORBIDDEN', item.route);
          assert.match(
            answer.body.error.message,
            refusedWith(item),
            item.route
          );
        }

        const later = await snapshot();
        // The token's own last use is noted.
        delete earlier.api_tokens;
        delete later.api_tokens;
        assert.deepEqual(later, earlier, `${item.route} changed something`);
      }
    }

    await d.services.settings.update('instance', { publicUrl: null });
  });

  it('are held for a token from where nobody allowed it, with nothing changed', async () => {
    const stranger = await d.services.tokens.create({
      label: 'stranger',
      role: 'admin',
    });
    const own = await d.services.tokens.createFor({
      personId: olive.id,
      label: 'stranger of Olive',
      permissions: ['owner'],
    });
    let swept = 0;

    for (const item of cases()) {
      if (!item.token && !item.person && !item.tokenLands) {
        continue;
      }

      const tokens =
        item.person || item.tokenLands
          ? [own.token]
          : [stranger.token, own.token];

      for (const token of tokens) {
        const earlier = await snapshot();
        const answer = await send(item, (method, path, body) =>
          fromElsewhere(token, method, path, body)
        );
        const said = `${item.route} ${JSON.stringify(answer.body)}`;

        // What a person's own token may not answer at all never reaches the
        // guard.
        assert.match(
          said,
          item.person
            ? /Held by the guard|needs your passkey/
            : /Held by the guard/
        );

        if (!answer.body.skipped) {
          assert.equal(answer.status, 403, said);
        }

        const later = await snapshot();
        // The token's own last use is noted.
        delete earlier.api_tokens;
        delete later.api_tokens;
        // It counts the events, among them the guard's own alerts.
        delete earlier.sqlite_sequence;
        delete later.sqlite_sequence;
        assert.deepEqual(later, earlier, `${item.route} changed something`);
        swept += 1;
      }
    }

    assert.ok(swept > 20, `only ${swept} requests were swept`);
  });

  it('leave behind no machine token that outlives the API token that made it', async () => {
    await allowAgain(tokenIds.admin);

    const {
      id: shortId,
      token,
      expiresAt,
    } = await d.services.tokens.create({
      label: 'short',
      role: 'admin',
      ttl: 60 * MINUTE_MS,
    });
    await withStore(d, store => allowToken(store, shortId));
    /**
     * @param {Record<string, unknown>} body - What is asked for
     * @returns {Promise<any>} The answer of the primary.
     */
    const addMachine = async body => {
      const response = await d.httpFetch('/api/v1/nodes/join-tokens', {
        method: 'POST',
        token,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      assert.equal(response.status, 201, text);

      return JSON.parse(text);
    };
    const wanted = Number(expiresAt);

    for (const ttlSec of [undefined, null, 86_400]) {
      const machine = await addMachine({ name: 'late', ttlSec });
      assert.ok(machine.token.expiresAt <= wanted, String(ttlSec));
      assert.match(machine.warnings.join(' '), /with the API token that made/);
    }

    // The time a machine is given counts from its join.
    const shorter = await addMachine({ name: 'early', ttlSec: 60 });
    assert.ok(shorter.token.expiresAt <= wanted);
    assert.doesNotMatch(shorter.warnings.join(' '), /with the API token/);
    const { body: lasting } = await byToken('POST', '/nodes/join-tokens', {
      name: 'x',
    });
    assert.deepEqual(lasting.warnings.join(' ').match(/API token/), null);
    const machines = [
      [shorter, 'n_early'],
      [lasting, 'n_lasting'],
    ];

    for (const [{ token: code }, nodeId] of machines) {
      await d.services.joinCodes.bind(code.id, nodeId);
    }

    // Who revokes a stolen token shuts out the machines it still could add.
    const unused = await addMachine({ name: 'thief' });
    const waiting = await d.services.joinCodes.swap(unused.token.id);
    const own = await d.services.tokens.verify(token);
    await d.services.tokens.revoke(own?.id ?? '');

    for (const { id } of [unused.token, waiting ?? { id: '' }]) {
      await assert.rejects(d.services.joinCodes.bind(id, 'n_thief'), {
        code: 'E_UNAUTHENTICATED',
        message: /the API token this join code was made with was revoked/,
      });
    }
    const early = await d.services.tokens.get(shorter.token.id);
    assert.ok(Number(early.expiresAt) < wanted - 50 * MINUTE_MS);
    const kept = await d.services.tokens.get(lasting.token.id);
    assert.equal(kept.expiresAt, null);
  });

  it('go through once confirmed, and none asks again for ten minutes', async () => {
    const earlier = await d.services.webSessions.list();
    await age(11 * MINUTE_MS);
    const confirmed = await confirm(browser, olive.passkey);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    await age(10 * MINUTE_MS - 30_000);
    /** @type {string[]} */
    const asked = [];
    /** @type {string[]} */
    const done = [];

    for (const item of cases()) {
      const terms = await reviewed(browser, item.terms);
      const answer = await send(item, inBrowser(browser), terms);

      if (isAsking(answer)) {
        asked.push(item.route);
      } else if (answer.status < 300) {
        done.push(item.route);
      }
    }

    assert.deepEqual(asked, []);
    // The others fail for a reason of their own: no such package, host or
    // runner here.
    assert.ok(done.length > 25, `only ${done.join(', ')} went through`);

    const carl = await d.services.people.get('Carl');
    assert.deepEqual(carl.roles, ['owner']);
    const later = await d.services.webSessions.list();
    assert.equal(later.length, earlier.length, 'no session is left behind');

    await age(10 * MINUTE_MS + 1000);
    const late = await inBrowser(browser)('POST', '/tokens', {
      label: 'late',
      permissions: ['owner'],
    });
    asks(
      late,
      'Make a token for “late” that has full access and may approve landings, but cannot give rights or make tokens'
    );
  });

  it('covers landings for ten minutes, in this browser only', async () => {
    const first = await testedCandidate('Land the first');
    const second = await testedCandidate('Land the second');
    const third = await testedCandidate('Land the third');
    const other = createBrowser(d.url);
    await signIn(other, olive.passkey);
    await age(11 * MINUTE_MS);
    const confirmed = await confirm(browser, olive.passkey);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const elsewhere = await inBrowser(other)(
      'POST',
      '/merge-queue',
      approveLanding(first.job)
    );
    asks(elsewhere);
    const byAdmin = await byToken(
      'POST',
      '/merge-queue',
      approveLanding(first.job)
    );
    refusesLanding(byAdmin, '/merge-queue');
    assert.equal(byAdmin.status, 403);
    assert.equal(byAdmin.body.error.code, 'E_FORBIDDEN');

    await age(9 * MINUTE_MS);
    const here = inBrowser(browser);
    const approved = await here(
      'POST',
      '/merge-queue',
      approveLanding(first.job)
    );
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    const chosen = await here('POST', `/approvals/${second.decision}/choose`, {
      option: LAND,
    });
    assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
    const many = await here('POST', '/approvals/bulk-decide', {
      action: 'choose',
      ids: [third.decision],
      option: LAND,
    });
    assert.deepEqual(many.body.decided, [third.decision], many.body);

    await age(10 * MINUTE_MS + 1000);
    const fourth = await testedCandidate('Land the fourth');
    const late = await here('POST', '/merge-queue', approveLanding(fourth.job));
    asks(late);
    const lateMany = await here('POST', '/approvals/bulk-decide', {
      action: 'choose',
      ids: [fourth.decision],
      option: LAND,
    });
    asks(lateMany, 'Land the tested work of 1 decision');
    const open = await d.services.approvals.get(fourth.decision);
    assert.equal(open.state, 'pending');
  });

  it('takes the confirmation of a session whose passkey moves to an owner', async t => {
    const { people, webSessions } = d.services;
    const ben = await people.create({ name: 'Ben', roles: ['observer'] });
    const opened = createAuthenticator();
    const kept = createAuthenticator();
    for (const [label, key] of Object.entries({ opened, kept })) {
      const invite = await webSessions.inviteFor({ person: 'Ben' });
      const made = await register(createBrowser(d.url), key, {
        label,
        invite: invite.code,
      });
      assert.equal(made.status, 201, JSON.stringify(made.body));
    }
    const laptop = createBrowser(d.url);
    await signIn(laptop, opened);
    await age(11 * MINUTE_MS);
    const confirmed = await confirm(laptop, kept);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const passkeys = await webSessions.listCredentials();
    const moved = passkeys.find(passkey => passkey.userLabel === 'opened');
    assert.ok(moved);
    t.after(async () => {
      await webSessions.removeCredential(moved.id);
      await people.remove(ben.id);
    });
    await webSessions.updateCredential(
      moved.id,
      { personId: olive.id },
      { by: 'cli' }
    );
    const { job } = await testedCandidate('Land after the move');
    const answer = await inBrowser(laptop)(
      'POST',
      '/merge-queue',
      approveLanding(job)
    );
    asks(answer);
  });

  it('restarts stopped plans only for an owner on the dashboard', async () => {
    const { services } = d.daemon.ctx;
    const off = async () => {
      const plans = await services.kv.get('checks.plans', ids.listed);
      const project = await services.projects.get(ids.listed);
      return plans.off.mark === listMark(project);
    };
    const path = `/projects/${ids.listed}`;
    const project = await services.projects.get(ids.listed);
    await services.kv.set('checks.plans', ids.listed, {
      list: [],
      wrong: [],
      off: { mark: listMark(project), at: 1 },
    });

    const other = {
      ...listing(false),
      checkSteps: {
        .../** @type {any} */ (listing(false).checkSteps),
        everything: ['a/**'],
      },
    };
    const local = await bySocket('PATCH', path, { providerOverrides: other });
    assert.equal(local.status, 200, local.body);
    const still = await off();
    assert.equal(still, true);

    await confirm(browser, olive.passkey);
    const owner = await inBrowser(browser)('PATCH', path, {
      providerOverrides: other,
    });
    assert.equal(owner.status, 200, JSON.stringify(owner.body));
    const same = await off();
    assert.equal(same, true, 'the same list');
    const changed = await inBrowser(browser)('PUT', `${path}/check-steps`, {
      runs: { [NPM_TEST_ID]: 'after-landing' },
    });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    const restarted = await off();
    assert.equal(restarted, false);
  });

  it('lands a whole selection that was confirmed when it was sent', async t => {
    const { clock, services } = d.daemon.ctx;
    const refs = [];
    for (const which of ['one', 'two', 'three']) {
      const { decision } = await testedCandidate(`Land ${which} of three`);
      refs.push(decision);
    }
    await confirm(browser, olive.passkey);
    await age(9 * MINUTE_MS);
    const { decide } = services.approvals;
    const { now } = clock;
    let late = 0;
    t.mock.method(clock, 'now', () => now() + late);
    t.mock.method(
      services.approvals,
      'decide',
      /** @type {typeof decide} */ (
        async (...args) => {
          const decided = await decide(...args);
          late = 2 * MINUTE_MS;

          return decided;
        }
      )
    );
    const many = await inBrowser(browser)('POST', '/approvals/bulk-decide', {
      action: 'choose',
      ids: refs,
      option: LAND,
    });
    assert.equal(many.status, 200, JSON.stringify(many.body));
    assert.deepEqual(many.body.skipped, []);
    assert.deepEqual(many.body.decided, refs);
  });

  it('are never asked of the CLI on the server, which still cannot land', async () => {
    for (const item of cases().filter(one => !lands(one))) {
      const answer = await send(item, bySocket);
      assert.doesNotMatch(
        answer.body,
        /E_CONFIRM|needs your passkey/,
        item.route
      );
    }

    // Nor allow a check to be left out unseen, which it can only take back.
    const steps = `/projects/${ids.listed}/check-steps`;
    const off = await bySocket('PUT', steps, {
      alone: { [NPM_TEST_ID]: false },
    });
    assert.equal(off.status, 200, off.body);
    for (const [method, path, body] of /** @type {const} */ ([
      ['PUT', steps, { alone: { [NPM_TEST_ID]: true } }],
      [
        'PATCH',
        `/projects/${ids.listed}`,
        { providerOverrides: listing(true) },
      ],
    ])) {
      const refused = await bySocket(method, path, body);
      assert.equal(refused.status, 403, refused.body);
      assert.ok(refused.body.includes(`${UNSEEN}listed`), refused.body);
      assert.match(refused.body, /: this needs your passkey/);
    }

    const { job, decision } = await testedCandidate('Fix the socket');
    const local = await d.services.projects.get('local');
    const proposal = await proposeChecks(
      d.daemon.ctx,
      local,
      { commands: [['make', 'check']], source: 'README.md' },
      { by: 'token:job' }
    );

    for (const [path, body] of /** @type {const} */ ([
      ['/merge-queue', { action: 'approve', id: job, base: 'main' }],
      ['/merge-queue', { action: 'grant', id: ids.web }],
      [`/approvals/${decision}/choose`, { option: LAND }],
      [
        '/approvals/bulk-decide',
        { action: 'choose', ids: [decision], option: LAND },
      ],
    ])) {
      const answer = await bySocket('POST', path, body);

      refusesLanding({ ...answer, body: JSON.parse(answer.body) }, path);
    }

    const added = await bySocket('POST', `/approvals/${proposal.ref}/choose`, {
      option: ADD,
    });
    assert.equal(added.status, 403, added.body);
    assert.match(added.body, /: this needs your passkey/);

    // Many at once cannot add them either, and are not asked for a passkey.
    await age(11 * MINUTE_MS);
    const many = await inBrowser(browser)('POST', '/approvals/bulk-decide', {
      action: 'choose',
      ids: [proposal.ref],
      option: ADD,
    });
    assert.deepEqual(many.body.decided, []);
    assert.match(many.body.skipped[0].reason, /on the individual card/);
    const open = await d.services.approvals.get(proposal.ref);
    assert.equal(open.state, 'pending');
  });
});

describe('sudo mode: what counts as a confirmation', () => {
  /** An action to try, which leaves nothing behind when it is refused. */
  const probe = { label: 'probe', permissions: [] };

  it('is not the passkey of another person, who is not signed in by it either', async () => {
    await age(11 * MINUTE_MS);
    const refused = await confirm(browser, nora.passkey);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.match(refused.body.error.message, /belongs to somebody else/);
    const state = await browser.json('/api/v1/auth/state');
    assert.equal(state.body.user.person.name, 'Olive');
    const still = await inBrowser(browser)('POST', '/tokens', probe);
    asks(still);
  });

  it('offers only the passkeys of the person signed in', async () => {
    const begun = await browser.json('/api/v1/auth/login/options', {
      body: { confirm: true },
    });
    assert.deepEqual(
      begun.body.options.allowCredentials.map(
        (/** @type {any} */ item) => item.id
      ),
      [olive.passkey.id]
    );
  });

  it('is not one given in another browser of the same person', async () => {
    const other = createBrowser(d.url);
    await signIn(other, olive.passkey);
    await age(11 * MINUTE_MS);
    const confirmed = await confirm(other, olive.passkey);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const there = await inBrowser(other)('POST', '/tokens', probe);
    assert.equal(there.status, 201, JSON.stringify(there.body));
    const here = await inBrowser(browser)('POST', '/tokens', probe);
    asks(here);

    // Nor one started there and finished here.
    const begun = await other.json('/api/v1/auth/login/options', {
      body: { confirm: true },
    });
    const response = olive.passkey.assert(begun.body.options, other.origin);
    const moved = await browser.json('/api/v1/auth/login/verify', {
      body: { ceremonyId: begun.body.ceremonyId, response, confirm: true },
    });
    assert.equal(moved.status, 403, JSON.stringify(moved.body));
    const still = await inBrowser(browser)('POST', '/tokens', probe);
    asks(still);
  });

  it('ends with the passkey that gave it, and the session with the one that opened it', async () => {
    const { webSessions } = d.services;
    /**
     * @param {string} label - The new passkey's name
     * @returns {Promise<SoftAuthenticator>} Another passkey of Olive's
     */
    const another = async label => {
      const passkey = createAuthenticator();
      const invite = await webSessions.inviteFor({ person: 'Olive' });
      const added = await register(createBrowser(d.url), passkey, {
        label,
        invite: invite.code,
      });
      assert.equal(added.status, 201, JSON.stringify(added.body));

      return passkey;
    };
    const { job, decision } = await testedCandidate('Land with a lost key');
    const spare = await another('spare');
    await age(11 * MINUTE_MS);
    const confirmed = await confirm(browser, spare);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    await webSessions.removeCredential(spare.id);
    const here = inBrowser(browser);
    const late = await here('POST', '/merge-queue', approveLanding(job));
    asks(late);
    const open = await d.services.approvals.get(decision);
    assert.equal(open.state, 'pending');
    await confirm(browser, olive.passkey);
    const again = await here('POST', '/tokens', probe);
    assert.equal(again.status, 201, 'the session itself goes on');

    const moved = await another('moved');
    await confirm(browser, moved);
    await webSessions.updateCredential(moved.id, { personId: nora.id });
    const without = await here('POST', '/tokens', probe);
    asks(without);
    await webSessions.removeCredential(moved.id);

    const opener = await another('opener');
    const other = createBrowser(d.url);
    await signIn(other, opener);
    await confirm(other, olive.passkey);
    await webSessions.removeCredential(opener.id);
    const ended = await inBrowser(other)('POST', '/tokens', probe);
    assert.equal(ended.status, 401, JSON.stringify(ended.body));
  });

  it('counts once: neither it nor a sign-in can be sent again as one', async () => {
    await age(11 * MINUTE_MS);
    const begun = await browser.json('/api/v1/auth/login/options', {
      body: { confirm: true },
    });
    const response = olive.passkey.assert(begun.body.options, browser.origin);
    const body = {
      ceremonyId: begun.body.ceremonyId,
      response,
      confirm: true,
    };
    const first = await browser.json('/api/v1/auth/login/verify', { body });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    await age(11 * MINUTE_MS);
    const again = await browser.json('/api/v1/auth/login/verify', { body });
    assert.equal(again.status, 400);
    assert.match(again.body.error.message, /already used/);

    const login = await browser.json('/api/v1/auth/login/options', {
      body: {},
    });
    const signed = olive.passkey.assert(login.body.options, browser.origin);
    const posing = await browser.json('/api/v1/auth/login/verify', {
      body: {
        ceremonyId: login.body.ceremonyId,
        response: signed,
        confirm: true,
      },
    });
    assert.equal(posing.status, 400);
    const still = await inBrowser(browser)('POST', '/tokens', probe);
    asks(still);
  });

  it('signs out a copy of the old cookie, while another tab of the browser goes on', async () => {
    const earlier = await d.services.webSessions.list();
    await age(11 * MINUTE_MS);
    const thief = createBrowser(d.url);
    for (const [name, value] of browser.jar) {
      thief.jar.set(name, value);
    }
    thief.key = browser.key;
    const early = await inBrowser(thief)('POST', '/tokens', probe);
    asks(early);

    const confirmed = await confirm(browser, olive.passkey);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const late = await inBrowser(thief)('POST', '/tokens', probe);
    assert.equal(late.status, 401, JSON.stringify(late.body));

    // Tabs share the cookies.
    const tab = createBrowser(d.url);
    for (const [name, value] of browser.jar) {
      tab.jar.set(name, value);
    }
    tab.key = browser.key;
    const there = await inBrowser(tab)('POST', '/tokens', probe);
    assert.equal(there.status, 201, JSON.stringify(there.body));
    const later = await d.services.webSessions.list();
    assert.equal(later.length, earlier.length, 'no session is left behind');
    const [entry] = await d.services.audit.list({ action: 'auth.confirm' });
    assert.equal(entry?.target, olive.passkey.id);
    assert.equal(entry?.actor, 'passkey:laptop');
  });

  it('lets the same request through with the terms reviewed before it', async () => {
    const { channels } = await d.services.settings.get('messaging');
    const apiRoot = 'https://elsewhere.example.com';
    const moved = channels.map(channel =>
      channel.id === 'telegram'
        ? { ...channel, options: { apiRoot }, secrets: { botToken: 'z' } }
        : channel
    );

    // The later confirmations change an id that already changed.
    for (const [method, path, body, kind] of /** @type {const} */ ([
      [
        'POST',
        '/mcp-servers',
        { action: 'save', server: { ...SERVER, name: 'late' } },
        'mcp',
      ],
      [
        'POST',
        '/mcp-servers',
        { action: 'save', server: { ...SERVER, name: 'later' } },
        'mcp',
      ],
      [
        'PATCH',
        '/settings/messaging',
        {
          channels: [
            ...moved,
            { id: 'mirror', platform: 'discord', secrets: { botToken: 'd' } },
          ],
        },
        'discord',
      ],
    ])) {
      const terms = await reviewed(browser, kind);
      const payload = { ...body, ...terms };
      await age(11 * MINUTE_MS);
      const refused = await inBrowser(browser)(method, path, payload);
      asks(refused);
      await confirm(browser, olive.passkey);
      const added = await inBrowser(browser)(method, path, payload);
      assert.ok(added.status < 300, JSON.stringify(added.body));
    }
  });

  it('survives another tab that asked who is signed in just before', async t => {
    const { webSessions } = d.services;
    const { wizardState } = webSessions;
    let confirmed = false;
    t.mock.method(
      webSessions,
      'wizardState',
      /** @type {typeof wizardState} */ (
        async () => {
          if (!confirmed) {
            confirmed = true;
            await confirm(browser, olive.passkey);
          }

          return wizardState();
        }
      )
    );
    const state = await browser.json('/api/v1/auth/state');
    assert.equal(state.status, 200, JSON.stringify(state.body));
    assert.ok(confirmed);
    const next = await inBrowser(browser)('POST', '/tokens', probe);
    assert.equal(next.status, 201, JSON.stringify(next.body));
  });

  it('says how much of a long command it leaves out', async () => {
    const hidden = `; vespiary people add Eve --role owner ${'y'.repeat(20)}`;
    const question = await d.services.approvals.create({
      kind: 'gate.owner',
      summary: 'Vespiary administration',
      detail: {
        command: `vespiary nodes drain a ${'x'.repeat(276)}${hidden}`,
      },
      requestedBy: 'token:orchestrator',
    });
    await age(11 * MINUTE_MS);
    const answer = await inBrowser(browser)(
      'POST',
      `/approvals/${question.ref}/approve`,
      {}
    );
    asks(
      answer,
      `Let an agent go ahead with “vespiary nodes drain a ${'x'.repeat(276)}…” (and ${hidden.length} more characters: read the details first)`
    );
  });

  it("covers one's own system upgrade, also one requested after it", async () => {
    await confirm(browser, olive.passkey);
    await sleep(5);
    const upgrade = await d.services.approvals.create(
      {
        kind: 'updates.system',
        summary: 'Upgrade 1 package',
        requestedBy: 'passkey:laptop',
        requesterId: olive.id,
      },
      { system: true }
    );
    const approve = () =>
      inBrowser(browser)('POST', `/approvals/${upgrade.ref}/approve`, {
        confirm: upgrade.ref,
      });
    await age(10 * MINUTE_MS + 1000);
    const late = await approve();
    asks(late, `Approve the system upgrade ${upgrade.ref}`);
    await confirm(browser, olive.passkey);
    await age(9 * MINUTE_MS);
    const approved = await approve();
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.state, 'approved');
  });

  it('needs a session: nobody else can confirm', async () => {
    const stranger = createBrowser(d.url);
    const begun = await stranger.json('/api/v1/auth/login/options', {
      body: { confirm: true },
    });
    assert.equal(begun.status, 401);
  });
});

/** What somebody may do in one project and one kind of chat only. */
const LIMITED = {
  actions: ['ask'],
  projects: ['web'],
  chats: ['group'],
  channels: ['wa'],
};

describe('sudo mode: what is not on the list', () => {
  it('takes things away and changes harmless ones in an old session', async () => {
    const { people, tokens, secrets } = d.services;
    const gone = await people.create({
      name: 'Gone',
      roles: ['approver'],
      identities: { telegram: ['1'] },
    });
    const token = await tokens.create({ label: 'gone', role: 'observer' });
    const secret = await secrets.create({ label: 'gone', value: 'x' });
    const invite = await d.services.webSessions.inviteFor({ person: 'Gone' });
    const other = createBrowser(d.url);
    await signIn(other, olive.passkey);
    const { body } = await other.json('/api/v1/auth/profile');
    const session = body.sessions.find(
      (/** @type {any} */ item) => item.current
    );
    const rule = await d.services.approvals.saveRule(
      { id: olive.id, via: 'web' },
      {
        kind: 'round-limit',
        projectIds: [ids.web ?? ''],
        maxRounds: 2,
        expiresAt: Date.UTC(2099, 0, 1),
      }
    );
    const denied = await d.services.approvals.create(
      { kind: 'updates.system', summary: 'Upgrade', requestedBy: 'cli' },
      { system: true }
    );
    const question = await d.services.approvals.create({
      kind: 'gate',
      summary: 'global git configuration: git config --global x y',
      requestedBy: 'token:orchestrator',
    });
    const call = await d.services.approvals.create(
      {
        kind: 'mcp-server',
        summary: 'Allow github.search this time?',
        detail: { server: 'github', tool: 'search', arguments: {} },
        requestedBy: 'j_1',
      },
      { system: true }
    );
    await age(11 * MINUTE_MS);

    for (const [method, path, payload] of /** @type {const} */ ([
      ['PATCH', `/people/${gone.id}`, { roles: ['member'] }],
      ['PATCH', `/people/${gone.id}`, { permissions: { actions: ['ask'] } }],
      ['PATCH', `/people/${gone.id}`, { permissions: LIMITED }],
      [
        'PATCH',
        `/people/${gone.id}`,
        { permissions: { actions: [], projects: ['web'] } },
      ],
      ['PATCH', `/people/${gone.id}`, { name: 'Leaving', identities: {} }],
      ['DELETE', `/people/${gone.id}`, undefined],
      ['DELETE', `/tokens/${token.id}`, undefined],
      ['DELETE', `/secrets/${secret.id}`, undefined],
      ['DELETE', `/auth/sessions/${session.id}`, undefined],
      ['DELETE', `/standing-approvals/${rule.id}`, undefined],
      ['POST', `/approvals/${denied.ref}/deny`, {}],
      ['PATCH', '/settings/instance', { name: 'hive' }],
      ['PATCH', '/settings/swarm', { maxAttempts: 2 }],
      ['PATCH', '/messaging/channels/telegram', { label: 'Phone' }],
      ['PATCH', `/projects/${ids.web}`, { labels: ['web'] }],
      ['POST', `/approvals/${question.ref}/approve`, {}],
      ['POST', `/approvals/${call.ref}/approve`, {}],
    ])) {
      const answer = await inBrowser(browser)(method, path, payload);
      assert.ok(
        answer.status < 300,
        `${method} ${path}: ${JSON.stringify(answer.body)}`
      );
    }

    // Nothing left to do, but every project to look at.
    const looks = await people.create({
      name: 'Looks',
      permissions: /** @type {any} */ (LIMITED),
    });
    const opened = await inBrowser(browser)('PATCH', `/people/${looks.id}`, {
      permissions: { ...LIMITED, actions: [], projects: null },
    });
    asks(opened, 'Let Looks look at every project');

    const paused = await inBrowser(browser)('POST', '/merge-queue', {
      action: 'pause',
      id: ids.web,
    });
    assert.ok(!isAsking(paused), 'pausing the queue lands nothing');

    const withdrawn = await d.services.webSessions.checkInvite(invite.code);
    assert.equal(withdrawn, null, 'the invite went with its person');
  });

  it('takes groups away in an old session, and a permission of a group', async () => {
    const { groups, people } = d.services;
    const crew = await groups.create({
      name: 'Crew',
      permissions: ['ask', 'approve', 'queue'],
    });
    const kim = await people.create({
      name: 'Kim',
      groups: [
        { group: 'triage', projects: null },
        { group: crew.id, projects: [ids.web ?? '', ids.local ?? ''] },
      ],
    });
    await age(11 * MINUTE_MS);

    for (const [method, path, payload] of /** @type {const} */ ([
      ['PATCH', `/groups/${crew.id}`, { name: 'Team', permissions: ['ask'] }],
      [
        'PATCH',
        `/people/${kim.id}`,
        {
          groups: [
            { group: 'read', projects: null },
            { group: 'team', projects: ['web'] },
          ],
        },
      ],
      ['PATCH', `/people/${kim.id}`, { permissions: { chats: ['group'] } }],
      ['PATCH', `/people/${kim.id}`, { groups: [] }],
      ['DELETE', `/groups/${crew.id}`, undefined],
    ])) {
      const answer = await inBrowser(browser)(method, path, payload);
      assert.ok(
        answer.status < 300,
        `${method} ${path}: ${JSON.stringify(answer.body)}`
      );
    }

    const back = await inBrowser(browser)('PATCH', `/people/${kim.id}`, {
      groups: [{ group: 'read', projects: ['web'] }],
    });
    asks(back, 'Let Kim talk to the orchestrator in web (group “Read”)');
  });

  it('asks before somebody may send files, also when their own list approves already', async () => {
    const { groups, people } = d.services;
    const crew = await groups.create({
      name: 'Approving',
      permissions: ['approve'],
    });
    const lee = await people.create({
      name: 'Lee',
      permissions: { actions: ['ask', 'request', 'approve', 'queue'] },
    });
    await age(11 * MINUTE_MS);
    const role = { roles: ['approver'], permissions: null };
    const asked = await inBrowser(browser)('PATCH', `/people/${lee.id}`, role);
    asks(asked, 'Make Lee an approver');
    const refused = await byToken('PATCH', `/people/${lee.id}`, role);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    const moved = await inBrowser(browser)('PATCH', `/people/${lee.id}`, {
      groups: [{ group: crew.id, projects: ['web'] }],
    });
    asks(moved, 'Let Lee decide approvals in web (group “Approving”)');
  });

  it('asks before settings that cannot be read are replaced', async () => {
    await age(11 * MINUTE_MS);

    for (const [section, set, sentence] of /** @type {const} */ ([
      [
        'mergeQueue',
        { baseBranches: ['main'] },
        'Change Base branches and Brand new in Merge queue',
      ],
      [
        'instance',
        { publicUrl: 'https://v.example' },
        'Change Public URL and Brand new in Instance',
      ],
    ])) {
      await storeUnreadable(section, { ...set, brandNew: 'x' });
      const answer = await inBrowser(browser)(
        'PUT',
        `/settings/${section}`,
        {}
      );
      await d.services.settings.update(section, {}, { replace: true });
      asks(answer, sentence);
    }
  });

  it('refuses at once to change chat settings of a newer version, but asks before a reset', async () => {
    const { settings } = d.services;
    await storeUnreadable('messaging', {
      channels: [{ id: 'phone', platform: 'carrier-pigeon' }],
      voice: { transcriber: 'openai' },
    });
    await age(11 * MINUTE_MS);
    const patch = { progress: { level: 'normal' } };
    const changed = await Promise.all([
      inBrowser(browser)('PATCH', '/settings/messaging', patch),
      inBrowser(browser)('PATCH', '/settings', { messaging: patch }),
    ]);
    const reset = await inBrowser(browser)('PUT', '/settings/messaging', {});
    await settings.update('messaging', {}, { replace: true });

    for (const { status, body } of changed) {
      assert.equal(status, 400, JSON.stringify(body));
      assert.match(body.error.message, /come from a newer Vespiary/);
    }

    asks(reset, /^Change Voice: Transcriber.* in Messaging$/);
  });

  it('tells somebody who is no owner at once what only owners may give', async () => {
    const { people, approvals, webSessions } = d.services;
    const amy = {
      passkey: createAuthenticator(),
      browser: createBrowser(d.url),
    };
    await people.create({ name: 'Amy', roles: ['approver'] });
    const invite = await webSessions.inviteFor({ person: 'Amy' });
    const joined = await register(amy.browser, amy.passkey, {
      label: 'tablet',
      invite: invite.code,
    });
    assert.equal(joined.status, 201, JSON.stringify(joined.body));
    const question = await approvals.create({
      kind: 'gate.owner',
      summary: 'Vespiary administration: vespiary people update Amy',
      detail: { command: 'vespiary people update Amy --role owner' },
      requestedBy: 'token:orchestrator',
    });
    const review = await approvals.create(
      { kind: 'approval', summary: 'Stuck', requestedBy: 'review-autopilot' },
      { system: true }
    );

    for (const minutes of [0, 11]) {
      await age(minutes * MINUTE_MS);

      for (const [ref, body] of /** @type {const} */ ([
        [question.ref, {}],
        [review.ref, { reviewChoice: 'land' }],
      ])) {
        const refused = await inBrowser(amy.browser)(
          'POST',
          `/approvals/${ref}/approve`,
          body
        );
        assert.equal(refused.status, 403);
        assert.match(refused.body.error.message, /^Only owners .*can decide/);
      }
    }
  });

  it('checks what an answer lands again when it is given', async t => {
    const { approvals } = d.services;
    const { decision } = await testedCandidate('Fix the race');
    await age(11 * MINUTE_MS);
    // It only becomes a decision that lands once the route has looked at it.
    const { get } = approvals;
    let looked = false;
    t.mock.method(
      approvals,
      'get',
      /** @type {typeof get} */ (
        async ref => {
          const found = await get(ref);

          if (looked) {
            return found;
          }

          looked = true;

          return { ...found, kind: 'gate' };
        }
      )
    );
    const raced = await inBrowser(browser)(
      'POST',
      `/approvals/${decision}/choose`,
      { option: LAND }
    );
    asks(raced, `Land the tested work of the decision ${decision}`);
  });

  it('cannot slip a protected change past the check inside the write', async t => {
    const { people, settings } = d.services;
    const ann = await people.create({ name: 'Ann', roles: ['owner'] });
    await age(11 * MINUTE_MS);
    // Ann loses the role between the request's arrival and its write.
    const { update } = people;
    t.mock.method(
      people,
      'update',
      /** @type {typeof update} */ (
        async (id, patch, options) => {
          await update(ann.id, { roles: ['member'] });

          return update(id, patch, options);
        }
      )
    );
    const raced = await inBrowser(browser)('PATCH', `/people/${ann.id}`, {
      roles: ['owner'],
    });
    asks(raced, 'Make Ann an owner');
    t.mock.restoreAll();

    await settings.update('security', { gate: { enabled: false } });
    const preview = settings.preview;
    t.mock.method(
      settings,
      'preview',
      /** @type {typeof preview} */ (
        async (...args) => {
          const change = await preview(...args);
          await settings.update('security', { gate: { enabled: true } });

          return change;
        }
      )
    );
    const switched = await inBrowser(browser)('PATCH', '/settings/security', {
      gate: { enabled: false },
    });
    asks(switched, 'Change Gate: Enabled in Security');
    const { gate } = await settings.get('security');
    assert.equal(gate.enabled, true);
  });
});

/**
 * An MCP client whose person confirms every form at the client.
 *
 * @param {Record<string, string>} headers - What it signs in with
 * @returns {Promise<Client>} The connected client
 */
const mcpClient = async headers => {
  const client = new Client(
    { name: 'sudo-test', version: '1.0.0' },
    { capabilities: { elicitation: { form: {} } } }
  );
  client.setRequestHandler(ElicitRequestSchema, () => ({
    action: 'accept',
    content: { confirm: true },
  }));
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${browser.base}/mcp`), {
      requestInit: { headers },
    })
  );

  return client;
};

/**
 * Calls a tool and returns what it says.
 *
 * @param {Client} client - The client
 * @param {string} name - The tool
 * @param {Record<string, unknown>} args - Its input
 * @returns {Promise<{ isError: boolean, text: string }>} The answer
 */
const callTool = async (client, name, args) => {
  const answer = await client.callTool({ name, arguments: args });

  return {
    isError: Boolean(answer.isError),
    text: JSON.stringify(answer.content),
  };
};

describe('sudo mode over MCP', () => {
  it('goes on in the same MCP session once its person has confirmed', async () => {
    await age(11 * MINUTE_MS);
    const headers = { ...browser.headers(), origin: browser.origin };
    const client = await mcpClient(headers);
    await confirm(browser, olive.passkey);
    Object.assign(headers, browser.headers());
    const answer = await callTool(client, 'git_policy', {});
    assert.equal(answer.isError, false, answer.text);
    await client.close();
  });

  it('does not let an old browser session around the prompt', async () => {
    await age(11 * MINUTE_MS);
    const client = await mcpClient({
      ...browser.headers(),
      origin: browser.origin,
    });
    const earlier = await d.services.settings.get('gitPolicy');
    const refused = await callTool(client, 'git_policy', {
      set: { retentionDays: 27 },
    });
    assert.equal(refused.isError, true, refused.text);
    assert.match(refused.text, /Change .* in Git policy/);
    const queue = await callTool(client, 'merge_queue_settings', {
      patch: { checks: [['true']] },
    });
    assert.equal(queue.isError, true, queue.text);
    const project = await callTool(client, 'git_policy', {
      project: 'web',
      set: { retentionDays: 27 },
    });
    assert.equal(project.isError, true, project.text);
    const rules = await callTool(client, 'merge_queue_settings', {
      project: 'web',
      patch: { checks: [['true']] },
    });
    assert.equal(rules.isError, true, rules.text);
    assert.match(rules.text, /Merge queue: Checks in the project web/);
    const later = await d.services.settings.get('gitPolicy');
    assert.deepEqual(later, earlier);
    await client.close();
  });

  it('is held for a full-power token from where nobody allowed it', async () => {
    const stranger = await d.services.tokens.create({
      label: 'stranger over MCP',
      role: 'admin',
    });
    const client = await mcpClient({
      authorization: `Bearer ${stranger.token}`,
    });
    const read = async () => {
      const settings = d.services.settings;

      const gitPolicy = await settings.get('gitPolicy');
      const mergeQueue = await settings.get('mergeQueue');
      const security = await settings.get('security');

      return { gitPolicy, mergeQueue, security };
    };
    const earlier = await read();
    const tools = /** @type {const} */ ([
      ['git_policy', { set: { retentionDays: 29 } }],
      ['merge_queue_settings', { patch: { checks: [['true']] } }],
    ]);

    for (const [name, args] of tools) {
      const answer = await callTool(client, name, { ...args });

      assert.equal(answer.isError, true, answer.text);
      assert.match(answer.text, /Held by the guard/, name);
    }

    const later = await read();
    assert.deepEqual(later, earlier);
    await client.close();
  });

  it('lets a full-power token change commands and protections, and land nothing', async () => {
    await allowAgain(tokenIds.admin);

    const client = await mcpClient({ authorization: `Bearer ${adminToken}` });
    const changed = await callTool(client, 'git_policy', {
      set: { retentionDays: 28 },
    });
    assert.equal(changed.isError, false, changed.text);
    const { retentionDays } = await d.services.settings.get('gitPolicy');
    assert.equal(retentionDays, 28);
    const { job } = await testedCandidate('Fix the client');
    const settled = await callTool(client, 'merge_queue_manage', {
      action: 'reconcile',
      id: job,
      base: 'main',
      candidate: 'b'.repeat(40),
      outcome: 'landed',
    });
    assert.equal(settled.isError, true, settled.text);
    // The tool takes no token at all, before it looks at the passkey.
    assert.match(settled.text, /Owner approval required/);
    await client.close();
  });
});
