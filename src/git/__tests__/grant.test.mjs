import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { invalid } from '#core/errors.mjs';
import { pushAccess } from '#executor/unpushed.mjs';
import { testAccount } from '#git/checks.mjs';
import { MINTED_NAMESPACE } from '#git/constants.mjs';
import { needsCredential } from '#git/credential-wait.mjs';
import { transportFor } from '#git/credentials.mjs';
import {
  buildGrant,
  matchesAccountHost,
  releaseGrants,
  resolveProject,
} from '#git/grant.mjs';
import { mintInstallationToken } from '#git/minting.mjs';
import { appKey } from '#test/app-key.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { createTestServices } from '#test/services.mjs';

const APP_KEY = appKey();

const silent = { warn() {} };

/**
 * Services with one GitHub project.
 *
 * @returns {Promise<Awaited<ReturnType<typeof createTestServices>> & { projectId: string }>}
 * The services and the project id
 */
const withProject = async () => {
  const t = await createTestServices();
  const project = await t.services.projects.create({
    name: 'web',
    sourceKind: 'git',
    source: 'git@github.com:acme/web.git',
  });

  return Object.assign(t, { projectId: project.id });
};

describe('git grants', () => {
  it('resolves mappings first, then host defaults, then the global profile', async () => {
    await using t = await withProject();
    const { git, projects } = t.services;
    const project = await projects.get('web');
    const none = await resolveProject(t.services, project);
    assert.equal(none.repo?.host, 'github.com');
    assert.equal(none.account, null);
    assert.equal(none.profile, null);

    await git.createAccount({
      label: 'gh',
      host: 'github.com',
      hostType: 'github',
      method: 'token',
      secret: 't',
      isDefault: true,
    });
    const meProfile = await git.createProfile({
      name: 'me',
      userName: 'Me',
      userEmail: 'me@example.com',
      isDefault: true,
    });
    await git.createProfile({
      name: 'gh',
      userName: 'Me',
      userEmail: 'me@users.noreply.github.com',
      hosts: ['github.com'],
    });
    const defaults = await resolveProject(t.services, project);
    assert.equal(defaults.accountFrom, 'host-default');
    assert.equal(defaults.profile?.name, 'gh');
    assert.equal(defaults.profileFrom, 'host-default');

    await git.setMapping(project.id, { profileId: meProfile.id });
    const mapped = await resolveProject(t.services, project);
    assert.equal(mapped.profile?.name, 'me');
    assert.equal(mapped.profileFrom, 'mapping');
    assert.equal(mapped.accountFrom, 'host-default');
  });

  for (const method of /** @type {const} */ (['token', 'ssh'])) {
    it(`rejects cross-host Git credentials for grants and probes (${method})`, async () => {
      await using t = await withProject();
      const account = await t.services.git.createAccount({
        label: 'other',
        host: 'other.example',
        hostType: 'generic',
        method,
        secret: 'private',
      });
      await t.services.git.setMapping(t.projectId, { accountId: account.id });
      const deps = {
        services: t.services,
        host: {
          fetch: createFakeHost({}).fetch,
          now: Date.now,
          git: 'missing-git',
        },
        log: silent,
        home: t.paths.home,
      };
      await assert.rejects(
        buildGrant(deps, {
          jobId: 'j_wrong',
          projectId: t.projectId,
          purpose: 'job',
          mode: 'rw',
        }),
        /outside the configured git host/
      );
      const check = await testAccount(deps, account.id);
      assert.deepEqual(check.repos, []);
    });
  }

  it('allows an SSH port on the account host but keeps HTTPS ports distinct', () => {
    const repo = { host: 'github.com:2222', path: 'acme/web' };
    assert.ok(
      matchesAccountHost('github.com', { ...repo, transport: 'ssh' }, 'ssh')
    );
    assert.ok(
      !matchesAccountHost('github.com', { ...repo, transport: 'https' }, 'ssh')
    );
    const alias = { host: 'ssh.github.com:443', path: 'acme/web' };
    assert.ok(
      matchesAccountHost('github.com', { ...alias, transport: 'ssh' }, 'ssh')
    );
    assert.ok(
      !matchesAccountHost('github.com', { ...alias, transport: 'https' }, 'ssh')
    );
    assert.ok(
      !matchesAccountHost('gitlab.com', { ...alias, transport: 'ssh' }, 'ssh')
    );
  });

  it('rejects credentials outside the installation for default, mapped and import destinations', async () => {
    await using t = await withProject();
    const host = createFakeHost({});
    const deps = {
      services: t.services,
      host: { fetch: host.fetch, now: t.clock.now.bind(t.clock) },
      log: silent,
    };
    const account = await t.services.git.createAccount({
      label: 'subpath',
      host: 'github.com',
      hostType: 'github',
      apiUrl: 'https://github.com/forge/api/v3',
      method: 'github-app',
      secret: APP_KEY,
      appId: '12345',
      isDefault: true,
    });
    const request = {
      jobId: 'j_scope',
      projectId: t.projectId,
      purpose: /** @type {const} */ ('job'),
      mode: /** @type {const} */ ('rw'),
    };
    const grant = await buildGrant(deps, request);
    assert.equal(grant.transport, null);
    await t.services.git.setMapping(t.projectId, { accountId: account.id });
    await assert.rejects(
      () => buildGrant(deps, request),
      /outside the configured git host/
    );
    for (const repoHost of ['github.com', 'other.example.test']) {
      const repo = { host: repoHost, path: 'forge-other/acme/web' };
      await assert.rejects(
        () => transportFor(deps, account, repo),
        /outside the configured git host/
      );
    }
    assert.equal(host.calls.length, 0);
  });

  it('warns before work when the checked GitHub token lacks workflow scope', async () => {
    await using t = await withProject();
    const { services, projectId } = t;
    await services.projects.update(projectId, { pushBranches: true });
    const account = await services.git.createAccount({
      label: 'gh',
      host: 'github.com',
      hostType: 'github',
      method: 'token',
      secret: 'test',
      isDefault: true,
    });
    await services.git.recordAccountCheck(account.id, {
      check: { status: 'ok', detail: 'ok', at: 1, scopes: ['repo'] },
    });
    const grant = await buildGrant(
      {
        services,
        host: { fetch: createFakeHost({}).fetch, now: Date.now },
        log: silent,
      },
      { jobId: 'j_1', projectId, purpose: 'job', mode: 'rw' }
    );
    assert.match(grant.notes.join(' '), /Workflows read and write/);
  });

  it('mints a GitHub App token for the one repository, keeps it in the daemon and revokes both transport grants', async () => {
    await using t = await withProject();
    const host = createFakeHost({
      'GET https://api.github.com/repos/acme/web/installation': {
        body: { id: 7, permissions: { workflows: 'write' } },
      },
      'POST https://api.github.com/app/installations/7/access_tokens':
        call => ({
          status: 201,
          body: {
            token: call.body.permissions.pull_requests
              ? 'ghs_tools'
              : 'ghs_minted',
            expires_at: '2026-12-17T13:00:00Z',
          },
        }),
      'DELETE https://api.github.com/installation/token': { status: 204 },
    });
    const { git } = t.services;
    const app = await git.createAccount({
      label: 'app',
      host: 'github.com',
      hostType: 'github',
      method: 'github-app',
      appId: '12345',
      secret: APP_KEY,
    });
    const botProfile = await git.createProfile({
      name: 'bot',
      userName: 'Bot',
      userEmail: 'bot@example.com',
      signing: 'none',
    });
    await git.setMapping(t.projectId, {
      accountId: app.id,
      profileId: botProfile.id,
      tools: true,
    });
    const deps = {
      services: t.services,
      host: {
        fetch: host.fetch,
        now: () => Date.parse('2026-12-17T12:00:00Z'),
      },
      log: silent,
    };
    const grant = await buildGrant(deps, {
      jobId: 'j_1',
      projectId: t.projectId,
      purpose: 'job',
      mode: 'rw',
    });

    assert.deepEqual(grant.identity, { name: 'Bot', email: 'bot@example.com' });
    assert.equal(grant.signing, null);
    assert.equal(grant.transport?.kind, 'https');
    assert.equal(
      grant.transport?.kind === 'https' && grant.transport.username,
      'x-access-token'
    );
    assert.equal(
      grant.transport?.kind === 'https' && grant.transport.password,
      'ghs_minted'
    );
    assert.equal(grant.tools, null);
    const mints = host.calls.filter(call =>
      call.url.endsWith('/access_tokens')
    );
    assert.deepEqual(mints[0]?.body, {
      repositories: ['web'],
      permissions: { contents: 'read', metadata: 'read' },
    });
    assert.equal(mints.length, 1);
    const mint = mints[0];
    assert.match(
      mint?.headers.authorization ?? '',
      /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/
    );

    const sealed = await t.store.get(
      'SELECT value FROM kv WHERE namespace = ?',
      [MINTED_NAMESPACE]
    );
    assert.doesNotMatch(String(sealed?.value), /ghs_minted/);

    const push = await buildGrant(deps, {
      jobId: 'j_1',
      projectId: t.projectId,
      purpose: 'push',
      mode: 'rw',
    });
    assert.equal(push.tools, null);
    const pushMint = host.calls
      .filter(call => call.url.endsWith('/access_tokens'))
      .at(-1);
    assert.deepEqual(pushMint?.body.permissions, {
      workflows: 'write',
      contents: 'write',
      metadata: 'read',
    });

    const revoked = await releaseGrants(deps, 'j_1');
    assert.equal(revoked, 2);
    const revokes = host.calls.filter(call => call.method === 'DELETE');
    assert.equal(revokes.length, 2);
    assert.equal(revokes[0]?.headers.authorization, 'Bearer ghs_minted');
    assert.equal(revokes[1]?.headers.authorization, 'Bearer ghs_minted');

    const revoked2 = await releaseGrants(deps, 'j_1');
    assert.equal(revoked2, 0);
  });

  it('releases an old GitLab job token only where it was minted', async () => {
    await using t = await createTestServices();
    const { git, kv } = t.services;
    const { id } = await git.createAccount({
      label: 'lab',
      host: 'gitlab.example.com',
      hostType: 'gitlab',
      method: 'token',
      secret: 'glpat-old',
    });
    const record = {
      kind: 'gitlab',
      apiUrl: 'https://gitlab.example.com/api/v4',
      accountId: id,
      project: 'acme/web',
      tokenId: 7,
    };
    const release =
      'https://gitlab.example.com/api/v4/projects/acme%2Fweb/access_tokens/7';
    const host = createFakeHost({ [`DELETE ${release}`]: { status: 204 } });
    const deps = {
      services: t.services,
      host: { fetch: host.fetch, now: Date.now },
      log: silent,
      home: t.paths.home,
    };
    await kv.set(MINTED_NAMESPACE, 'j_same', [record]);
    const same = await releaseGrants(deps, 'j_same');
    assert.equal(same, 1);
    assert.equal(host.calls.length, 1);

    await kv.set(MINTED_NAMESPACE, 'j_moved', [record]);
    await git.updateAccount(id, {
      apiUrl: 'https://new.example.net/api/v4',
      secret: 'glpat-new',
    });
    const moved = await releaseGrants(deps, 'j_moved');
    assert.equal(host.calls.length, 1, 'the new token stays with its URL');
    assert.equal(moved, 0);
  });

  it('gives a read-only job no gh token even with tools on', async () => {
    await using t = await withProject();
    const host = createFakeHost({
      'GET https://api.github.com/repos/acme/web/installation': {
        body: { id: 7 },
      },
      'POST https://api.github.com/app/installations/7/access_tokens': {
        status: 201,
        body: { token: 'ghs_daemon', expires_at: '2026-12-17T13:00:00Z' },
      },
    });
    const app = await t.services.git.createAccount({
      label: 'app',
      host: 'github.com',
      hostType: 'github',
      method: 'github-app',
      appId: '12345',
      secret: APP_KEY,
    });
    await t.services.git.setMapping(t.projectId, {
      accountId: app.id,
      tools: true,
    });
    const grant = await buildGrant(
      {
        services: t.services,
        host: {
          fetch: host.fetch,
          now: () => Date.parse('2026-12-17T12:00:00Z'),
        },
        log: silent,
      },
      { jobId: 'j_ro', projectId: t.projectId, purpose: 'job', mode: 'ro' }
    );
    assert.equal(grant.tools, null);
    assert.deepEqual(grant.notes, []);
    const mints = host.calls.filter(call =>
      call.url.endsWith('/access_tokens')
    );
    assert.equal(mints.length, 1, 'only the daemon transport token');
    assert.deepEqual(mints[0]?.body.permissions, {
      contents: 'read',
      metadata: 'read',
    });
  });

  it('never mints a glab token and keeps the PAT in the daemon', async () => {
    await using t = await createTestServices();
    const project = await t.services.projects.create({
      name: 'lab',
      sourceKind: 'git',
      source: 'https://gitlab.com/group/sub/lab.git',
    });
    const host = createFakeHost({
      'POST https://gitlab.com/api/v4/projects/group%2Fsub%2Flab/access_tokens':
        { status: 201, body: { id: 99, token: 'glpat-job' } },
      'DELETE https://gitlab.com/api/v4/projects/group%2Fsub%2Flab/access_tokens/99':
        { status: 204 },
    });
    await t.services.git.createAccount({
      label: 'lab',
      host: 'gitlab.com',
      hostType: 'gitlab',
      method: 'token',
      secret: 'glpat-owner',
      isDefault: true,
    });
    await t.services.git.setMapping(project.id, { tools: true });
    const deps = {
      services: t.services,
      host: {
        fetch: host.fetch,
        now: () => Date.parse('2026-12-17T12:00:00Z'),
      },
      log: silent,
    };
    const grant = await buildGrant(deps, {
      jobId: 'j_2',
      projectId: project.id,
      purpose: 'job',
      mode: 'rw',
    });
    assert.deepEqual(grant.transport, {
      kind: 'https',
      host: 'gitlab.com',
      username: 'oauth2',
      password: 'glpat-owner',
      expiresAt: null,
    });
    assert.equal(grant.tools, null);
    assert.deepEqual(host.calls, []);
  });

  it('gives SSH accounts their key, notes what it cannot do, and leaves path projects alone', async () => {
    await using t = await withProject();
    const host = createFakeHost({});
    const deps = {
      services: t.services,
      host: { fetch: host.fetch, now: Date.now },
      log: silent,
    };
    await t.services.git.createAccount({
      label: 'key',
      host: 'github.com',
      hostType: 'github',
      method: 'ssh',
      secret: 'PRIVATE KEY',
      isDefault: true,
    });
    await t.services.git.setMapping(t.projectId, { tools: true });
    const grant = await buildGrant(deps, {
      jobId: 'j_3',
      projectId: t.projectId,
      purpose: 'job',
      mode: 'rw',
    });
    assert.deepEqual(grant.transport, {
      kind: 'ssh',
      host: 'github.com',
      privateKey: 'PRIVATE KEY',
    });
    assert.equal(grant.tools, null);
    assert.deepEqual(grant.notes, []);

    const folder = await t.services.projects.create({
      name: 'local',
      sourceKind: 'path',
      source: '/srv/local',
    });
    await t.services.git.setMapping(folder.id, { accountId: 'key' });
    const local = await buildGrant(deps, {
      jobId: 'j_4',
      projectId: folder.id,
      purpose: 'push',
      mode: 'rw',
    });
    assert.deepEqual(local.pushProject, {
      sourceKind: 'path',
      source: '/srv/local',
      defaultBranch: null,
    });
    assert.equal(local.transport, null);
    await t.services.projects.update(folder.id, {
      providerOverrides: { jobBranchPatterns: ['feat/*'] },
    });
    const fresh = await buildGrant(deps, {
      jobId: 'j_4',
      projectId: folder.id,
      purpose: 'push',
      mode: 'rw',
    });
    assert.deepEqual(fresh.pushProject?.jobBranchPatterns, ['feat/*']);
    assert.match(local.notes[0] ?? '', /no remote repository/);
    assert.equal(host.calls.length, 0);
  });
});

for (const [name, checkedLater, options] of /** @type {const} */ ([
  ['the review is on', true, { review: true }],
  ['the queue lands on its default branch', true, { bases: ['main'] }],
  ['the queue lands on its target', true, { bases: ['next'], baseRef: 'next' }],
  ['the queue lands elsewhere', false, { bases: ['next'] }],
  ['nothing follows', false, {}],
  ['the project keeps its branches', false, { bases: ['main'], local: true }],
])) {
  it(`says whether finished work is checked again when ${name}`, async () => {
    await using t = await createTestServices();
    const {
      review = false,
      bases,
      baseRef = null,
      local,
    } = /** @type {{review?:boolean,bases?:string[],baseRef?:string,local?:boolean}} */ (
      options
    );
    const project = await t.services.projects.create({
      name: 'web',
      sourceKind: 'git',
      source: 'https://git.example.com/acme/web.git',
      defaultBranch: 'main',
      pushBranches: !local,
      providerOverrides: {
        review: { enabled: review },
        ...(bases && { mergeQueue: { enabled: true, baseBranches: bases } }),
      },
    });
    const deps = {
      services: t.services,
      host: { fetch, now: Date.now },
      log: silent,
    };
    const request = {
      jobId: 'j_1',
      projectId: project.id,
      mode: /** @type {const} */ ('rw'),
      baseRef,
    };
    const grant = await buildGrant(deps, { ...request, purpose: 'job' });
    assert.equal(grant.checkedLater, checkedLater);
    const commit = await buildGrant(deps, { ...request, purpose: 'commit' });
    assert.equal(commit.checkedLater, undefined);
  });
}

it('gives the name and signing of a commit while the login is expired', async () => {
  await using t = await withProject();
  const { git: accounts } = t.services;
  await accounts.createAccount({
    label: 'expired',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    secret: 'private',
    isDefault: true,
    expiresAt: 1,
  });
  await accounts.createProfile({
    name: 'default',
    userName: 'Ada',
    userEmail: 'ada@example.com',
    signing: 'signer',
    publicKey: 'ssh-ed25519 AAAA test',
    isDefault: true,
  });
  const deps = {
    services: t.services,
    host: { fetch, now: Date.now },
    log: silent,
  };
  const request = {
    jobId: 'j_1',
    projectId: t.projectId,
    mode: /** @type {const} */ ('rw'),
  };
  await assert.rejects(buildGrant(deps, { ...request, purpose: 'push' }), {
    code: 'E_UNAVAILABLE',
  });
  const grant = await buildGrant(deps, { ...request, purpose: 'commit' });
  assert.equal(grant.transport, null);
  assert.equal(grant.pushProject, undefined);
  assert.deepEqual(grant.identity, { name: 'Ada', email: 'ada@example.com' });
  assert.equal(grant.signing?.kind, 'signer');
  assert.deepEqual(grant.branchRules, []);
});

it('rechecks the CLI deadline after audit before dispatch to a satellite', async () => {
  await using t = await withProject();
  let now = Date.now();
  const expiresAt = now + 120_000;
  await t.services.git.createAccount({
    label: 'shared',
    method: 'cli',
    host: 'github.com',
    hostType: 'github',
    isDefault: true,
    expiresAt,
    secret: JSON.stringify({
      cli: 'gh',
      dir: 'a'.repeat(32),
      accessToken: 'fake-shared-token',
      owner: 'alpha',
      refreshedAt: now,
      expiresAt,
    }),
  });
  const services = {
    ...t.services,
    audit: {
      ...t.services.audit,
      record: async () => {
        now += 60_000;
        return 'fake-audit-id';
      },
    },
  };
  await assert.rejects(
    buildGrant(
      { services, host: { fetch, now: () => now }, log: silent },
      {
        jobId: 'j_delivery',
        projectId: t.projectId,
        purpose: 'job',
        mode: 'ro',
      }
    ),
    /alpha.*last refreshed/
  );
});

it('rejects a GitHub installation response reflecting its App JWT', async () => {
  await assert.rejects(
    mintInstallationToken(
      {
        now: Date.now,
        fetch: async (url, init) =>
          url.endsWith('/installation')
            ? Response.json({ id: 7 })
            : Response.json(
                { token: init?.headers?.authorization?.slice(7) },
                { status: 201 }
              ),
      },
      { apiUrl: 'https://api.github.com', appId: '123', privateKey: APP_KEY },
      { path: 'acme/web', permissions: { contents: 'read' } }
    ),
    { code: 'E_INVALID' }
  );
});

/** Ask for a credential that the host refuses.
 * @param {'github-app'|'oauth'} method - Account
 * @param {()=>Promise<Response>} answer - Answer to the failed request
 * @param {'job'|'push'} [purpose] - Preparation or publication
 * @param {boolean} [lookup] - Fail installation lookup before minting */
async function refusedGrant(method, answer, purpose = 'push', lookup = false) {
  await using t = await withProject();
  await t.services.git.createAccount({
    label: 'web',
    host: 'github.com',
    hostType: 'github',
    isDefault: true,
    ...(method === 'oauth'
      ? {
          method,
          clientId: 'client',
          expiresAt: 1,
          secret: JSON.stringify({
            accessToken: 'old',
            refreshToken: 'first',
            clientSecret: 'client-secret',
          }),
        }
      : { method, secret: APP_KEY, appId: '12345' }),
  });
  const deps = {
    services: t.services,
    host: {
      now: Date.now,
      /**
       * @param {string} url - Endpoint
       * @returns {Promise<Response>}
       */
      fetch: async url =>
        !lookup && url.endsWith('/installation')
          ? Response.json({ id: 7 })
          : answer(),
    },
    log: silent,
  };
  /** Request the transport for this stage.
   * @returns {ReturnType<typeof buildGrant>} The requested grant */
  const ask = () =>
    buildGrant(deps, {
      jobId: 'j_push',
      projectId: t.projectId,
      purpose,
      mode: 'rw',
    });
  if (purpose === 'job') {
    await ask();
  } else {
    await pushAccess(t.paths.home, ask);
  }
}

for (const purpose of /** @type {const} */ (['job', 'push'])) {
  for (const [method, lookup] of /** @type {const} */ ([
    ['oauth', false],
    ['github-app', true],
    ['github-app', false],
  ])) {
    it(`marks temporary ${method} ${lookup ? 'lookup' : 'token'} failures during ${purpose} as credential waits`, async () => {
      for (const status of [429, 503]) {
        await assert.rejects(
          refusedGrant(
            method,
            async () => Response.json({}, { status }),
            purpose,
            lookup
          ),
          needsCredential
        );
      }
    });
  }
}

for (const [method, status, body, code] of /** @type {const} */ ([
  ['github-app', 422, { message: 'Permission denied' }, 'E_CONFLICT'],
  ['github-app', 403, { message: 'Installation suspended' }, 'E_CONFLICT'],
  ['github-app', 401, { message: 'Wrong key' }, 'E_CONFLICT'],
  ['github-app', 403, { message: 'API rate limit exceeded' }, 'E_UNAVAILABLE'],
  ['github-app', 429, {}, 'E_UNAVAILABLE'],
  ['github-app', 503, {}, 'E_UNAVAILABLE'],
  ['oauth', 400, { error: 'invalid_grant' }, 'E_UNAVAILABLE'],
  ['oauth', 200, { error: 'bad_refresh_token' }, 'E_UNAVAILABLE'],
  ['oauth', 401, { error: 'invalid_client' }, 'E_CONFLICT'],
])) {
  const answer = JSON.stringify(body);
  const wait = code === 'E_UNAVAILABLE' ? 'waits' : 'stops';
  it(`${wait} after a push grant was refused: ${method} ${status} ${answer}`, async () => {
    await assert.rejects(
      refusedGrant(method, async () => Response.json(body, { status })),
      { code }
    );
  });
}

it('waits for a host that is away, but not for an address the settings block', async () => {
  for (const [error, code] of /** @type {const} */ ([
    [new Error('timeout'), 'E_UNAVAILABLE'],
    [invalid('Git host address is blocked'), 'E_CONFLICT'],
  ])) {
    await assert.rejects(
      refusedGrant('github-app', async () => {
        throw error;
      }),
      { code }
    );
  }
});

it('grants mapped SSH aliases and custom ports only over SSH', async () => {
  await using t = await createTestServices();
  const { services } = t;
  const account = await services.git.createAccount({
    label: 'key',
    host: 'github.com',
    hostType: 'github',
    method: 'ssh',
    secret: 'PRIVATE KEY',
  });
  const deps = {
    services,
    host: { fetch: createFakeHost({}).fetch, now: Date.now },
    log: silent,
  };
  const token = await services.git.createAccount({
    label: 'token',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    secret: 'private',
  });
  const git = join(t.paths.home, 'probe');
  await writeFile(
    git,
    '#!/bin/sh\ncase "$4" in ssh://git@ssh.github.com:443/acme/web.git|ssh://git@github.com:2222/acme/web.git) exit 0;; *) exit 1;; esac\n',
    { mode: 0o700 }
  );
  for (const host of ['ssh.github.com:443', 'github.com:2222']) {
    const project = await services.projects.create({
      name: host.split(':')[0],
      sourceKind: 'git',
      source: `ssh://git@${host}/acme/web.git`,
    });
    await services.git.setMapping(project.id, { accountId: account.id });
    const grant = await buildGrant(deps, {
      jobId: 'test',
      projectId: project.id,
      purpose: 'job',
      mode: 'rw',
    });
    assert.deepEqual(grant.transport, {
      kind: 'ssh',
      host,
      privateKey: 'PRIVATE KEY',
    });
    const result = await resolveProject(services, {
      ...project,
      source: `https://${host}/acme/web.git`,
    });
    assert.equal(result.account, null);
    const probe = await testAccount(
      { ...deps, home: t.paths.home, host: { ...deps.host, git } },
      account.id
    );
    assert.equal(probe.repos?.[0]?.ok, true);
    await services.git.setMapping(project.id, { accountId: token.id });
    const mappedToken = await resolveProject(services, project);
    assert.equal(mappedToken.account, null);
    await assert.rejects(
      buildGrant(deps, {
        jobId: 'test',
        projectId: project.id,
        purpose: 'job',
        mode: 'rw',
      }),
      /outside the configured git host/
    );
    await assert.rejects(
      transportFor(deps, token, { host, path: 'acme/web', transport: 'ssh' }),
      /outside the configured git host/
    );
  }
});

it('reuses a rotated OAuth credential across concurrent and stale grants', async () => {
  await using t = await createTestServices();
  const { services } = t;
  const account = await services.git.createAccount({
    label: 'lab',
    host: 'gitlab.com',
    hostType: 'gitlab',
    method: 'oauth',
    clientId: 'client',
    expiresAt: 1,
    secret: JSON.stringify({ accessToken: 'old', refreshToken: 'first' }),
  });
  let calls = 0;
  const host = {
    now: () => 1000,
    fetch: async () => {
      calls++;
      return Response.json({
        access_token: 'new',
        refresh_token: 'second',
        expires_in: 3600,
      });
    },
  };
  const grant = () =>
    transportFor({ services, host }, account, {
      host: account.host,
      path: 'org/demo',
    });
  const results = await Promise.all([grant(), grant()]);
  const reused = await grant();
  results.push(reused);
  assert.equal(calls, 1);
  for (const { transport } of results) {
    assert.ok(transport.kind === 'https');
    assert.equal(transport.password, 'new');
    assert.equal(transport.expiresAt, 3601000);
  }
  const stored = await services.secrets.resolve(account.secretRef);
  assert.equal(JSON.parse(String(stored)).refreshToken, 'second');
});
