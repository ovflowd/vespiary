import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';

import { MINTED_NAMESPACE } from '#git/constants.mjs';
import {
  buildGrant,
  ghEnv,
  releaseGrants,
  resolveProject,
} from '#git/grant.mjs';
import { mintInstallationToken } from '#git/minting.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { createTestServices } from '#test/services.mjs';

const APP_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();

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

  it('mints a GitHub App token for the one repository, gives gh a separate one that cannot push, and revokes both', async () => {
    await using t = await withProject();
    const host = createFakeHost({
      'GET https://api.github.com/repos/acme/web/installation': {
        body: { id: 7 },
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
    assert.deepEqual(grant.tools, { GH_TOKEN: 'ghs_tools' });
    const mints = host.calls.filter(call =>
      call.url.endsWith('/access_tokens')
    );
    assert.deepEqual(mints[0]?.body, {
      repositories: ['web'],
      permissions: { contents: 'write', metadata: 'read' },
    });
    assert.deepEqual(mints[1]?.body, {
      repositories: ['web'],
      permissions: {
        contents: 'read',
        metadata: 'read',
        pull_requests: 'write',
      },
    });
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
      contents: 'write',
      metadata: 'read',
    });

    const revoked = await releaseGrants(deps, 'j_1');
    assert.equal(revoked, 3);
    const revokes = host.calls.filter(call => call.method === 'DELETE');
    assert.equal(revokes.length, 3);
    assert.equal(revokes[0]?.headers.authorization, 'Bearer ghs_minted');
    assert.equal(revokes[1]?.headers.authorization, 'Bearer ghs_tools');

    const revoked2 = await releaseGrants(deps, 'j_1');
    assert.equal(revoked2, 0);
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
    assert.match(grant.notes[0] ?? '', /read-write/);
    const mints = host.calls.filter(call =>
      call.url.endsWith('/access_tokens')
    );
    assert.equal(mints.length, 1, 'only the daemon transport token');
    assert.deepEqual(mints[0]?.body.permissions, {
      contents: 'write',
      metadata: 'read',
    });
  });

  it('mints and revokes a GitLab project token for glab, and keeps the PAT in the daemon', async () => {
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
    assert.deepEqual(grant.tools, {
      GITLAB_TOKEN: 'glpat-job',
      GITLAB_HOST: 'gitlab.com',
    });
    const created = host.calls[0];
    assert.equal(created?.headers.authorization, 'Bearer glpat-owner');
    assert.equal(created?.body.expires_at, '2026-12-19');
    assert.deepEqual(created?.body.scopes, ['api']);
    assert.equal(created?.body.access_level, 30);
    const revoked3 = await releaseGrants(deps, 'j_2');
    assert.equal(revoked3, 1);
    assert.equal(host.calls.at(-1)?.method, 'DELETE');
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
    assert.match(grant.notes[0] ?? '', /short-lived|GitHub App/);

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
    assert.match(local.notes[0] ?? '', /no remote repository/);
    assert.equal(host.calls.length, 0);
  });
  it('gives a GitLab project token at least a day, even when minted just before midnight UTC', async () => {
    await using t = await createTestServices();
    const project = await t.services.projects.create({
      name: 'lab',
      sourceKind: 'git',
      source: 'https://gitlab.com/group/lab.git',
    });
    const host = createFakeHost({
      'POST https://gitlab.com/api/v4/projects/group%2Flab/access_tokens': {
        status: 201,
        body: { id: 5, token: 'glpat-late' },
      },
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
    const now = Date.parse('2026-12-17T23:50:00Z');
    const deps = {
      services: t.services,
      host: { fetch: host.fetch, now: () => now },
      log: silent,
    };
    const grant = await buildGrant(deps, {
      jobId: 'j_late',
      projectId: project.id,
      purpose: 'job',
      mode: 'rw',
    });
    assert.equal(grant.tools?.GITLAB_TOKEN, 'glpat-late');
    const expires = host.calls[0]?.body.expires_at;
    assert.equal(expires, '2026-12-19');
    // GitLab ends the token at 00:00 UTC on that date.
    const lifetime = Date.parse(`${expires}T00:00:00Z`) - now;
    assert.ok(lifetime > 24 * 60 * 60 * 1000, `lifetime ${lifetime} ms`);
  });

  it('mints nothing for an account the settings would refuse now, and says why', async () => {
    await using t = await createTestServices();
    const project = await t.services.projects.create({
      name: 'lab',
      sourceKind: 'git',
      source: 'https://gitlab.com/group/lab.git',
    });
    const host = createFakeHost({});
    await t.services.git.createAccount({
      label: 'signin',
      host: 'gitlab.com',
      hostType: 'gitlab',
      method: 'oauth',
      clientId: 'c',
      secret: JSON.stringify({
        accessToken: 'gloas-x',
        refreshToken: null,
        clientSecret: null,
      }),
      isDefault: true,
    });
    await t.services.git.setMapping(project.id, { tools: true });
    const grant = await buildGrant(
      {
        services: t.services,
        host: { fetch: host.fetch, now: Date.now },
        log: silent,
      },
      { jobId: 'j_signin', projectId: project.id, purpose: 'job', mode: 'rw' }
    );
    assert.equal(grant.tools, null);
    assert.equal(grant.transport?.kind, 'https', 'the clone still works');
    assert.match(
      grant.notes[0] ?? '',
      /GitLab token .*: signin is a GitLab sign-in, and no test has shown it has the api scope/
    );
    assert.equal(host.calls.length, 0, 'no token was minted');
  });

  it('runs the job without glab when the host refuses to mint its token', async () => {
    await using t = await createTestServices();
    const project = await t.services.projects.create({
      name: 'lab',
      sourceKind: 'git',
      source: 'https://gitlab.com/group/lab.git',
    });
    const host = createFakeHost({
      'POST https://gitlab.com/api/v4/projects/group%2Flab/access_tokens': {
        status: 403,
        body: { message: '403 Forbidden' },
      },
    });
    await t.services.git.createAccount({
      label: 'lab',
      host: 'gitlab.com',
      hostType: 'gitlab',
      method: 'token',
      secret: 'glpat-developer',
      isDefault: true,
    });
    await t.services.git.setMapping(project.id, { tools: true });
    /** @type {unknown[]} */
    const warned = [];
    const deps = {
      services: t.services,
      host: { fetch: host.fetch, now: Date.now },
      log: { warn: (/** @type {unknown} */ data) => warned.push(data) },
    };
    const grant = await buildGrant(deps, {
      jobId: 'j_free',
      projectId: project.id,
      purpose: 'job',
      mode: 'rw',
    });
    assert.equal(grant.tools, null);
    assert.equal(grant.transport?.kind, 'https', 'the clone still works');
    assert.match(grant.notes[0] ?? '', /not signed in/);
    assert.doesNotMatch(grant.notes[0] ?? '', /glpat-developer/);
    assert.equal(warned.length, 1);
    const revoked = await releaseGrants(deps, 'j_free');
    assert.equal(revoked, 0);
  });

  it('gives gh the token in the variable it reads for each GitHub host', () => {
    assert.deepEqual(ghEnv('github.com', 't'), { GH_TOKEN: 't' });
    assert.deepEqual(ghEnv('acme.ghe.com', 't'), {
      GH_TOKEN: 't',
      GH_HOST: 'acme.ghe.com',
    });
    assert.deepEqual(ghEnv('github.example.com', 't'), {
      GH_ENTERPRISE_TOKEN: 't',
      GH_HOST: 'github.example.com',
    });
  });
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
