import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { testSession } from '#api/auth/__tests__/session-case.mjs';
import { doctorChecks } from '#git/doctor.mjs';
import { buildGrant } from '#git/grant.mjs';
import { createGitModule } from '#git/index.mjs';
import { createIntegrationsModule } from '#integrations/index.mjs';
import { gitIntegrations } from '#integrations/kinds/git.mjs';
import { keepCredentials } from '#services/restore-credentials.mjs';
import { pendingReviews } from '#services/terms.mjs';
import { expectJson, startTestDaemon } from '#test/daemon.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { createTestServices } from '#test/services.mjs';
import { PG_URL } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

/** The scopes the host says each token has. */
const SCOPES = /** @type {Record<string, string | undefined>} */ ({
  'shared-token': 'repo',
  'first-token': 'repo',
  'second-token': 'repo, read:project',
});

let down = false;

const host = createFakeHost({
  'GET https://api.github.com/user': ({ headers }) => {
    if (down) {
      return { status: 503, body: { message: 'Unavailable' } };
    }
    const scopes = SCOPES[String(headers.authorization).replace(/^\S+ /, '')];

    return {
      body: { id: 1, login: 'octocat' },
      headers: /** @type {Record<string, string>} */ (
        scopes ? { 'x-oauth-scopes': scopes } : {}
      ),
    };
  },
  'GET https://api.github.com/repos/octo/web': {
    body: { permissions: { push: true } },
  },
});

/** @type {TestDaemon} */
let d;
/** @type {any} */
let web;
/** @type {any} */
let site;
/** @type {any} */
let shared;

/**
 * @param {string} path - Under /api/v1
 * @param {string} method - The HTTP method
 * @param {unknown} [body] - Sent as JSON
 * @returns {Promise<Response>} The answer to the CLI on the server
 */
const call = (path, method, body) =>
  d.adminFetch(`/api/v1${path}`, {
    method,
    ...(body ? { body: JSON.stringify(body) } : {}),
    headers: body ? { 'content-type': 'application/json' } : {},
  });

/**
 * @param {string} [kind] - The host's terms
 * @returns {Promise<object>} A fresh review of them
 */
const terms = async (kind = 'github') => {
  const response = await call('/integrations/terms/challenge', 'POST', {
    kind,
  });
  const { challengeId, termsVersion } = await expectJson(response, 200);

  return { challengeId, termsVersion, accepted: true };
};

/**
 * @returns {Promise<Response>} The answer to a token for the project `app`, on
 * a server of one's own
 */
const storeOnForge = async () => {
  const receipt = await terms('gitea');

  return call('/git/mappings/app/tokens/git', 'PUT', {
    ...receipt,
    secret: 'made-up-token',
  });
};

/**
 * @param {string} use - `git` or `github-projects`
 * @param {string} secret - The token
 * @returns {Promise<any>} The stored account
 */
const store = async (use, secret) => {
  const receipt = await terms();
  const response = await call(`/git/mappings/web/tokens/${use}`, 'PUT', {
    ...receipt,
    secret,
  });

  return expectJson(response, 200);
};

/**
 * @param {string} projectId - The project
 * @returns {Promise<any>} Its row of GET /git/mappings
 */
const rowOf = async projectId => {
  const response = await call('/git/mappings', 'GET');
  const { projects } = await expectJson(response, 200);

  return projects.find((/** @type {any} */ row) => row.projectId === projectId);
};

/**
 * @param {string} projectId - The project
 * @returns {Promise<string | undefined>} The token its jobs push with
 */
const pushToken = async projectId => {
  const grant = await buildGrant(
    {
      services: d.services,
      host: { fetch: host.fetch, now: Date.now },
      log: { warn: () => {} },
    },
    { jobId: 'job_1', projectId, purpose: 'push', mode: 'rw' }
  );

  return /** @type {any} */ (grant.transport)?.password;
};

/**
 * @returns {Promise<number>} How many secrets are stored
 */
const secretCount = async () => {
  const secrets = await d.services.secrets.list();

  return secrets.length;
};

before(async () => {
  d = await startTestDaemon({
    modules: [
      createGitModule({ fetch: host.fetch }),
      createIntegrationsModule(),
    ],
  });
  web = await d.services.projects.create({
    name: 'web',
    sourceKind: 'git',
    source: 'https://github.com/octo/web.git',
  });
  site = await d.services.projects.create({
    name: 'site',
    sourceKind: 'git',
    source: 'https://github.com/octo/site.git',
  });
  shared = await d.services.git.createAccount({
    label: 'work',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    secret: 'shared-token',
  });
});

after(() => d.stop());

describe('a token for one project', () => {
  /** @type {any} */
  let own;

  it('is stored, used by the project and tested', async () => {
    own = await store('git', 'first-token');

    assert.equal(own.projectId, web.id);
    assert.equal(own.label, 'Project token');
    assert.equal(own.host, 'github.com');
    assert.equal(own.lastCheck.status, 'ok', own.lastCheck.detail);
    assert.ok(!JSON.stringify(own).includes('first-token'));
    const row = await rowOf(web.id);
    assert.equal(row.accountId, own.id);
    assert.equal(row.accountFrom, 'mapping');
    assert.deepEqual(
      row.projectAccounts.map((/** @type {any} */ item) => item.id),
      [own.id]
    );
    const token = await pushToken(web.id);
    assert.equal(token, 'first-token');
  });

  it('says what the project’s account lacks when none is chosen', async () => {
    const row = await rowOf(web.id);
    assert.equal(row.projectsAccountId, null);
    assert.match(row.projectsNote, /missing the read:project scope/);

    const response = await call('/git/mappings/web/projects-account', 'PUT', {
      account: null,
    });

    const saved = await expectJson(response, 200);
    assert.match(saved.projectsNote, /missing the read:project scope/);
  });

  it('can be tested again', async () => {
    const test = async () => {
      const response = await call('/git/mappings/web/tokens/git/test', 'POST');

      return expectJson(response, 200);
    };
    down = true;
    const failed = await test();
    assert.equal(failed.status, 'fail');
    const row = await rowOf(web.id);
    assert.equal(row.projectAccounts[0].lastCheck.status, 'fail');

    down = false;
    const again = await test();

    assert.equal(again.status, 'ok', again.detail);
    const none = await call(
      '/git/mappings/web/tokens/github-projects/test',
      'POST'
    );
    const noneBody = await none.text();
    assert.equal(none.status, 404, noneBody);
  });

  it('is in the doctor’s report, named with its project', async () => {
    const named = /^git account Project token of web$/;
    const response = await call('/git/doctor', 'GET');
    const { checks } = await expectJson(response, 200);
    assert.ok(checks.some((/** @type {any} */ item) => named.test(item.label)));

    const cut = await doctorChecks(d.services, Date.now(), {
      everyProject: false,
    });

    assert.ok(!cut.some(item => named.test(item.label)));
    const person = await d.services.people.create({
      name: 'Lou',
      groups: [{ group: 'read', projects: ['site'] }],
    });
    const session = await testSession(d.services, {
      credentialId: 'cred-lou',
      personId: person.id,
      userLabel: 'Lou',
    });
    const limited = await d.httpFetch('/api/v1/git/doctor', {
      headers: session.headers,
    });
    const report = await expectJson(limited, 200);
    assert.ok(
      !report.checks.some((/** @type {any} */ item) => named.test(item.label))
    );
  });

  it('asks for a review of changed terms, as other accounts do', async () => {
    const key = `github:${own.id}`;
    const receipt = await d.services.kv.get('integration.terms', key);
    await d.services.kv.set('integration.terms', key, {
      ...receipt,
      version: 'an earlier one',
    });

    const refused = await call('/git/mappings/web/tokens/git/test', 'POST');

    const refusedBody = await refused.text();
    assert.equal(refused.status, 409, refusedBody);
    const waiting = await pendingReviews(d.services);
    assert.deepEqual(
      waiting.map(({ id, name }) => ({ id, name })),
      [{ id: `git:${own.id}`, name: 'Project token of web' }]
    );
    const review = await terms();
    const accepted = await call(
      `/integrations/git:${own.id}/terms`,
      'POST',
      review
    );
    await expectJson(accepted, 200);
    const left = await pendingReviews(d.services);
    assert.deepEqual(left, []);
    const tested = await call('/git/mappings/web/tokens/git/test', 'POST');
    await expectJson(tested, 200);
  });

  it('is offered to nothing else', async () => {
    const listed = await d.services.git.listAccounts();
    assert.deepEqual(
      listed.map(account => account.id),
      [shared.id]
    );
    const other = await rowOf(site.id);
    assert.deepEqual(other.projectAccounts, []);
    const token = await pushToken(site.id);
    assert.equal(token, undefined);

    const refused = [
      call('/git/mappings/site', 'PUT', { account: own.id }),
      call('/git/mappings/site', 'PUT', { account: 'Project token' }),
      call('/git/mappings/site/projects-account', 'PUT', { account: own.id }),
      call(`/git/accounts/${own.id}`, 'PATCH', { label: 'mine' }),
      call(`/git/accounts/${own.id}`, 'DELETE'),
      call(`/git/accounts/${own.id}/test`, 'POST'),
    ];
    for (const pending of refused) {
      const response = await pending;
      const responseBody = await response.text();
      assert.equal(response.status, 404, responseBody);
    }
    await assert.rejects(
      d.services.git.createProfile({
        name: 'bot',
        userName: 'Bot',
        userEmail: 'bot@example.com',
        accountId: own.id,
      }),
      /not found/
    );
  });

  it('is replaced, and its secret goes', async () => {
    const held = await secretCount();

    const next = await store('git', 'second-token');

    const left = await secretCount();
    assert.equal(left, held);
    assert.notEqual(next.id, own.id);
    const token = await pushToken(web.id);
    assert.equal(token, 'second-token');
    own = next;
  });

  it('is refused to an API token', async () => {
    const { token } = await d.services.tokens.create({
      label: 'admin',
      role: 'admin',
    });
    const receipt = await terms();
    const attempts = [
      ['tokens/git', { ...receipt, secret: 'another-token' }],
      ['projects-account', { account: shared.id }],
    ];

    for (const [path, body] of attempts) {
      const response = await d.httpFetch(`/api/v1/git/mappings/web/${path}`, {
        token,
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const responseBody = await response.text();
      assert.equal(response.status, 403, responseBody);
    }
    const row = await rowOf(web.id);
    assert.equal(row.accountId, own.id);
    assert.equal(row.projectsAccountId, null);
  });

  it('keeps the GitHub Projects account apart', async () => {
    const chosen = await call('/git/mappings/web/projects-account', 'PUT', {
      account: 'work',
    });
    const saved = await expectJson(chosen, 200);
    assert.equal(saved.projectsAccountId, shared.id);
    assert.match(saved.projectsNote, /Not confirmed/);

    const checked = await call(`/git/accounts/${shared.id}/test`, 'POST');
    await expectJson(checked, 200);
    const noted = await rowOf(web.id);
    assert.match(noted.projectsNote, /missing the read:project scope/);

    const mapped = await call('/git/mappings/web', 'PUT', { account: own.id });
    await expectJson(mapped, 200);
    const kept = await rowOf(web.id);
    assert.equal(kept.projectsAccountId, shared.id);
    const token = await pushToken(web.id);
    assert.equal(token, 'second-token');
    const removed = await call(`/git/accounts/${shared.id}`, 'DELETE');
    const removedBody = await removed.text();
    assert.equal(removed.status, 409, removedBody);

    const users = [
      { kind: 'github-projects', id: web.id, name: 'web', detachable: true },
    ];
    await gitIntegrations.detach(d.services, users, {
      force: true,
      by: 'cli',
    });
    const detached = await rowOf(web.id);
    assert.equal(detached.projectsAccountId, null);
    assert.equal(detached.accountId, own.id);
  });

  it('takes no account that cannot read GitHub Projects', async () => {
    const forge = await d.services.git.createAccount({
      label: 'lab',
      host: 'gitlab.com',
      hostType: 'gitlab',
      method: 'token',
      secret: 'lab-token',
    });

    const response = await call('/git/mappings/web/projects-account', 'PUT', {
      account: forge.id,
    });

    const responseBody = await response.text();
    assert.equal(response.status, 400, responseBody);
  });

  it('can be for GitHub Projects only', async () => {
    const projects = await store('github-projects', 'second-token');

    const row = await rowOf(web.id);
    assert.equal(row.projectsAccountId, projects.id);
    assert.equal(row.projectsNote, null);
    assert.equal(row.accountId, own.id);
    const response = await call('/git/mappings/web', 'PUT', {
      account: projects.id,
    });
    const responseBody = await response.text();
    assert.equal(response.status, 400, responseBody);

    const removed = await call(
      '/git/mappings/web/tokens/github-projects',
      'DELETE'
    );
    const removedBody = await removed.text();
    assert.equal(removed.status, 204, removedBody);
    const back = await rowOf(web.id);
    assert.equal(back.projectsAccountId, null);
    assert.equal(back.accountId, own.id);
  });

  it('stays in reach when no shared account tells its host', async () => {
    const forge = await d.services.git.createAccount({
      label: 'forge',
      host: 'git.example.test',
      hostType: 'gitea',
      method: 'token',
      secret: 'forge-token',
    });
    const app = await d.services.projects.create({
      name: 'app',
      sourceKind: 'git',
      source: 'https://git.example.test/team/app.git',
    });
    const first = await storeOnForge();
    await expectJson(first, 200);

    await d.services.git.removeAccount(forge.id);

    const row = await rowOf(app.id);
    assert.deepEqual(row.tokenTargets.git, {
      host: 'git.example.test',
      kind: 'gitea',
    });
    const replaced = await storeOnForge();
    await expectJson(replaced, 200);
    await d.services.projects.remove(app.id);
  });

  it('goes with its project', async () => {
    await store('github-projects', 'first-token');
    const held = await secretCount();

    await d.services.projects.remove(web.id);

    const accounts = await d.services.git.listProjectAccounts();
    const left = await secretCount();
    assert.deepEqual(accounts, []);
    assert.equal(left, held - 2);
  });
});

describe('a mapping saved beside a GitHub Projects choice', () => {
  it(
    'keeps the choice',
    { skip: !PG_URL && 'needs PostgreSQL: SQLite has one writer at a time' },
    async () => {
      await using t = await createTestServices({ driver: 'postgres' });
      const project = await t.services.projects.create({
        name: 'web',
        sourceKind: 'git',
        source: 'https://github.com/octo/web.git',
      });
      const account = await t.services.git.createAccount({
        label: 'work',
        host: 'github.com',
        hostType: 'github',
        method: 'token',
        secret: 'made-up-token',
      });
      await t.services.git.setMapping(project.id, {});
      const held = Promise.withResolvers();
      const release = Promise.withResolvers();
      const choosing = t.store.tx(async db => {
        await db.run(
          'UPDATE git_mappings SET projects_account_id = ? WHERE project_id = ?',
          [account.id, project.id]
        );
        const session = await db.get('SELECT pg_backend_pid() AS pid');
        held.resolve(session?.pid);
        await release.promise;
      });
      const holder = await held.promise;

      const mapping = t.services.git.setMapping(project.id, {});
      await waitUntil(
        () =>
          t.store.get(
            'SELECT pid FROM pg_stat_activity WHERE ? = ANY(pg_blocking_pids(pid))',
            [holder]
          ),
        { what: 'the mapping to wait for the choice' }
      );
      release.resolve(undefined);
      await choosing;
      const saved = await mapping;

      assert.equal(saved.projectsAccountId, account.id);
      const stored = await t.services.git.getMapping(project.id);
      assert.equal(stored?.projectsAccountId, account.id);
    }
  );
});

describe('a restore', () => {
  it('keeps the account of a project the backup has, and no other', async () => {
    const t = await createTestServices();
    try {
      const kept = await t.services.projects.create({
        name: 'kept',
        sourceKind: 'git',
        source: 'https://github.com/octo/kept.git',
      });
      const since = await t.services.projects.create({
        name: 'since',
        sourceKind: 'git',
        source: 'https://github.com/octo/since.git',
      });
      const token = {
        host: 'github.com',
        hostType: /** @type {const} */ ('github'),
        secret: 'made-up-token',
      };
      for (const { id } of [kept, since]) {
        await t.services.git.setProjectToken(id, 'git', token);
      }
      const secrets = await t.store.all('SELECT * FROM secrets');
      const held = await t.store.all('SELECT * FROM git_accounts');
      const mappings = await t.store.all('SELECT * FROM git_mappings');
      const current = {
        secrets,
        holders: { git_accounts: held },
        mappings,
        projects: new Set([kept.id, since.id]),
      };
      await t.store.run('DELETE FROM projects WHERE id = ?', [since.id]);
      await t.store.run('DELETE FROM git_mappings');
      await t.store.run('DELETE FROM git_accounts');

      await t.store.tx(db => keepCredentials(db, /** @type {any} */ (current)));

      const accounts = await t.services.git.listProjectAccounts();
      assert.deepEqual(
        accounts.map(account => account.projectId),
        [kept.id]
      );
    } finally {
      await t.cleanup();
    }
  });
});
