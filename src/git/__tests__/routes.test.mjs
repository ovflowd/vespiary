import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createClusterModule } from '#cluster/index.mjs';
import { createRemoteQueueClient } from '#cluster/remote-queue.mjs';
import { createTunnelClient } from '#cluster/tunnel/client.mjs';
import { getTunnelHub } from '#cluster/tunnel/hub.mjs';
import { findByIdOrName } from '#core/ids.mjs';
import { createLogger } from '#core/logger.mjs';
import { drawQr } from '#core/qr.mjs';
import { VERSION } from '#core/version.mjs';
import { createGitModule } from '#git/index.mjs';
import { appKey } from '#test/app-key.mjs';
import { ownerSession, startTestDaemon } from '#test/daemon.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { acknowledge } from '#test/terms.mjs';
import { waitUntil } from '#test/wait.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import { laneFor } from '../queue/policy.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

const FAKE_CLI = fileURLToPath(import.meta.resolve('#test/fake-git-cli.mjs'));

const APP_KEY = appKey();

const host = createFakeHost({
  'GET https://api.github.com/user': { body: { login: 'octocat' } },
  'GET https://api.github.com/repos/acme/web/installation': { body: { id: 3 } },
  'POST https://api.github.com/app/installations/3/access_tokens': call => ({
    status: 201,
    body: {
      token: call.body.permissions.pull_requests ? 'ghs_tools' : 'ghs_job',
      expires_at: '2099-01-01T00:00:00Z',
    },
  }),
  'DELETE https://api.github.com/installation/token': { status: 204 },
  'GET https://api.github.com/app': { body: { slug: 'legacy-app' } },
  'GET https://api.github.com/app/installations': {
    body: [{ permissions: { contents: 'write', members: 'read' } }],
  },
  'GET https://gitlab.com/api/v4/user': { body: { username: 'legacy-bot' } },
  'GET https://gitlab.com/api/v4/personal_access_tokens/self': {
    body: { scopes: ['api'] },
  },
  'POST https://gitlab.example.com/oauth/authorize_device': {
    body: {
      device_code: 'dev-lab',
      user_code: 'ABCD1234',
      verification_uri: 'https://gitlab.example.com/oauth/device',
      verification_uri_complete:
        'https://gitlab.example.com/oauth/device?user_code=ABCD1234',
      expires_in: 900,
      interval: 60,
    },
  },
  'GET https://git.example.com/api/v1/version': { body: { version: '1.24.0' } },
  'POST https://git.example.net/login/device/code': {
    body: {
      device_code: 'dev-odd',
      user_code: 'WXYZ-9876',
      verification_uri: 'https://elsewhere.example/login/device',
      expires_in: 900,
      interval: 60,
    },
  },
  'POST https://git.example.org/login/device/code': {
    body: {
      device_code: 'dev-sub',
      user_code: 'WXYZ-5432',
      verification_uri: 'https://login.git.example.org:8443/login/device',
      expires_in: 900,
      interval: 60,
    },
  },
});

/** @type {TestDaemon} */
let d;
let logs = '';

/**
 * Calls the API over the unix socket (admin) and parses the answer.
 *
 * @param {string} path - Below /api/v1
 * @param {{ method?: string, body?: unknown }} [init] - Method and body
 * @returns {Promise<{ status: number, body: any }>} The answer
 */
const call = async (path, init = {}) => {
  const response = await d.adminFetch(`/api/v1${path}`, init);
  const text = await response.text();

  return { status: response.status, body: text ? JSON.parse(text) : null };
};

before(async () => {
  d = await startTestDaemon({
    log: createLogger({
      destination: {
        write(line) {
          logs += line;
        },
      },
    }),
    modules: [
      createClusterModule(),
      createGitModule({ fetch: host.fetch, gh: FAKE_CLI }),
    ],
  });
  await d.services.projects.create({
    name: 'web',
    sourceKind: 'git',
    source: 'https://github.com/acme/web.git',
  });
});

after(async () => {
  await d.stop();
});

describe('git routes', () => {
  for (const { action, method, suffix, payload } of [
    { action: 'rm', method: 'DELETE', suffix: '' },
    { action: 'check', method: 'POST', suffix: '/check', payload: {} },
    {
      action: 'set',
      method: 'PATCH',
      suffix: '',
      payload: { userName: 'Changed' },
    },
  ]) {
    it(`returns 404 for ${action} when the resolved profile disappears`, async () => {
      const { git, secrets } = d.services;
      const identity = { userName: 'Bot', userEmail: 'bot@example.com' };
      const a = await git.createProfile({
        ...identity,
        name: `gone-${action}`,
      });
      const b = await git.createProfile({
        ...identity,
        name: `kept-${action}`,
        signing: 'ssh',
        publicKey: 'ssh-ed25519 test',
        secret: 'second',
      });
      const kept = await git.updateProfile(b.id, { name: a.id });
      const { body } = await call('/git/profiles');
      const resolved = findByIdOrName(body.profiles, a.name, 'git profile');
      assert.equal(resolved?.id, a.id);
      await git.removeProfile(a.id);

      const result = await call(`/git/profiles/${resolved?.id}${suffix}`, {
        method,
        body: payload,
      });
      assert.equal(result.status, 404);
      const surviving = await git.getProfile(b.id);
      assert.deepEqual(surviving, kept);
      const secret = await secrets.resolve(surviving.secretRef);
      assert.equal(secret, 'second');
    });
  }

  it('keeps malformed key bytes out of create and edit responses, logs and events', async () => {
    const identity = {
      name: 'broken',
      userName: 'Bot',
      userEmail: 'broken@example.com',
    };
    const added = await call('/git/profiles', {
      method: 'POST',
      body: identity,
    });
    const path = `/git/profiles/${added.body.id}`;
    let events = '';
    const off = d.daemon.ctx.events.on('*', event => {
      events += JSON.stringify(event);
    });
    for (const signing of ['ssh', 'gpg']) {
      const key = {
        signing,
        privateKey:
          '-----BEGIN PGP PRIVATE KEY BLOCK-----\nSENSITIVEKEYBYTES\n\ninvalid\n-----END PGP PRIVATE KEY BLOCK-----\n',
      };
      const created = await call('/git/profiles', {
        method: 'POST',
        body: { ...identity, name: 'import', ...key },
      });
      const edited = await call(path, { method: 'PATCH', body: key });
      for (const response of [created, edited]) {
        assert.equal(response.status, 400);
        assert.doesNotMatch(JSON.stringify(response.body), /SENSITIVEKEYBYTES/);
      }
    }
    off();
    assert.doesNotMatch(logs + events, /SENSITIVEKEYBYTES/);
    await call(path, { method: 'DELETE' });
  });

  it('checks unsigned rows and replaces signing keys in place', async () => {
    const added = await call('/git/profiles', {
      method: 'POST',
      body: { name: 'row', userName: 'Bot', userEmail: 'row@example.com' },
    });
    const path = `/git/profiles/${added.body.id}`;
    const checked = await call(`${path}/check`, { method: 'POST' });
    assert.equal(checked.body.status, 'ok');
    const renamed = await call(path, {
      method: 'PATCH',
      body: { name: 'edited', hosts: [] },
    });
    assert.equal(renamed.body.lastCheck.status, 'ok');
    const signed = await call(path, {
      method: 'PATCH',
      body: { signing: 'ssh', hosts: ['GitHub.COM'], userName: 'Other' },
    });
    assert.equal(signed.status, 200);
    assert.equal(signed.body.id, added.body.id);
    assert.equal(signed.body.lastCheck, null);
    assert.deepEqual(signed.body.hosts, ['github.com']);
    assert.equal(signed.body.hasKey, true);
    assert.equal(signed.body.secretRef, undefined);
    const stored = await d.services.git.getProfile(added.body.id);
    const stale = await call(path, {
      method: 'PATCH',
      body: {
        expectedUpdatedAt: renamed.body.updatedAt,
        signing: 'none',
        userName: 'Stale',
      },
    });
    assert.equal(stale.status, 409);
    assert.match(JSON.stringify(stale.body), /Reload/);
    await d.services.git.recordProfileCheck(
      stored.id,
      renamed.body.updatedAt,
      checked.body
    );
    const latest = await d.services.git.getProfile(stored.id);
    assert.equal(latest.secretRef, stored.secretRef);
    assert.equal(latest.lastCheck, null);
    const kept = await call(path, {
      method: 'PATCH',
      body: {
        expectedUpdatedAt: stored.updatedAt,
        userEmail: 'new@example.com',
      },
    });
    assert.equal(kept.body.publicKey, signed.body.publicKey);
    const invalid = await call(path, {
      method: 'PATCH',
      body: { signing: 'signer', publicKey: 'bad' },
    });
    assert.equal(invalid.status, 400);
    const rotated = await call(path, {
      method: 'PATCH',
      body: { generate: true },
    });
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.body.publicKey, signed.body.publicKey);
    await assert.rejects(d.services.secrets.resolve(stored.secretRef), {
      code: 'E_NOT_FOUND',
    });
    const unsigned = await call(path, {
      method: 'PATCH',
      body: { signing: 'none' },
    });
    assert.equal(unsigned.body.hasKey, false);
    assert.equal(unsigned.body.publicKey, null);
    await call(path, { method: 'DELETE' });
  });

  it('requires a passkey for landing even on the admin socket', async () => {
    const { token } = await d.services.tokens.create({
      label: 'queue admin',
      role: 'admin',
    });
    for (const action of ['approve', 'grant']) {
      const denied = await d.httpFetch('/api/v1/merge-queue', {
        token,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, id: 'web' }),
      });
      assert.equal(denied.status, 403);
      const result = await call('/merge-queue', {
        method: 'POST',
        body: { action, id: 'web' },
      });
      assert.equal(result.status, 403);
    }
  });
  it('changes every failed queue entry with one admin request', async () => {
    const { kv, projects, tokens } = d.services;
    const project = await projects.create({
      name: 'bulk-queue',
      sourceKind: 'git',
      source: 'https://git.example.com/acme/bulk.git',
      defaultBranch: 'main',
      pushBranches: true,
      providerOverrides: { mergeQueue: { enabled: true } },
    });
    const { key, terms } = await laneFor(d, project);
    const { token } = await tokens.create({ label: 'job', role: 'observer' });
    const common = {
      review: 'j_review',
      head: 'a'.repeat(40),
      reviewedAt: Date.now(),
      priority: 0,
      depends: [],
    };
    await kv.set('merge.queue', key, {
      project: project.id,
      name: project.name,
      base: 'main',
      key,
      terms,
      paused: false,
      entries: [
        { ...common, id: 'j_one', state: 'failed' },
        { ...common, id: 'j_two', state: 'failed' },
        { ...common, id: 'j_three', state: 'checking' },
      ],
    });
    // Without an approval that still stands, there is nothing to retry.
    for (const [action, status, state] of [
      ['retry-failed', 409, 'failed'],
      ['remove-failed', 200, 'removed'],
    ]) {
      const body = { action, id: project.id, base: 'main' };
      const denied = await d.httpFetch('/api/v1/merge-queue', {
        token,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(denied.status, 403);
      const done = await call('/merge-queue', { method: 'POST', body });
      assert.equal(done.status, status, JSON.stringify(done.body));
      const lane = await kv.get('merge.queue', key);
      const states = new Map(
        lane.entries.map((/** @type {any} */ e) => [e.id, e.state])
      );
      assert.equal(states.get('j_one'), state);
      assert.equal(states.get('j_two'), state);
      assert.equal(states.get('j_three'), 'checking');
      const again = await call('/merge-queue', { method: 'POST', body });
      assert.equal(again.status, 409);
    }
    await kv.delete('merge.queue', key);
    await projects.remove(project.id);
  });
  it('adds accounts and profiles without ever answering with a secret', async () => {
    const tokenReview = await acknowledge(d, 'github');
    const token = await call('/git/accounts', {
      method: 'POST',
      body: {
        ...tokenReview,
        label: 'pat',
        host: 'github.com',
        method: 'token',
        secret: 'github_pat_hidden',
      },
    });
    assert.equal(token.status, 201, JSON.stringify(token.body));
    assert.equal(token.body.hostType, 'github');
    assert.equal(token.body.hasSecret, true);
    const deployReview = await acknowledge(d, 'git');
    const deploy = await call('/git/accounts', {
      method: 'POST',
      body: {
        ...deployReview,
        label: 'deploy',
        host: 'git.example.com',
        hostType: 'generic',
        method: 'ssh',
        generate: true,
      },
    });
    assert.equal(deploy.status, 201);
    assert.match(deploy.body.publicKey, /^ssh-ed25519 /);
    const unknownReview = await acknowledge(d, 'git');
    const unknown = await call('/git/accounts', {
      method: 'POST',
      body: {
        ...unknownReview,
        label: 'x',
        host: 'git.example.com',
        method: 'token',
        secret: 'y',
      },
    });
    assert.equal(unknown.status, 400);

    const profile = await call('/git/profiles', {
      method: 'POST',
      body: {
        name: 'bot',
        userName: 'Bot',
        userEmail: 'bot@example.com',
        signing: 'ssh',
        generate: true,
        isDefault: true,
      },
    });
    assert.equal(profile.status, 201);
    assert.match(profile.body.publicKey, /^ssh-ed25519 \S+ bot@example\.com$/);
    assert.equal(profile.body.hasKey, true);

    const all = await call('/git');
    const text = JSON.stringify(all.body);
    assert.doesNotMatch(text, /github_pat_hidden|PRIVATE KEY|secretRef/);
    assert.deepEqual(
      all.body.projects.map((/** @type {any} */ row) => [
        row.project,
        row.profileFrom,
      ]),
      [['web', 'default']]
    );
  });

  it('refuses device creation by an admin token', async () => {
    const first = await d.services.tokens.create({
      label: 'same',
      role: 'admin',
    });
    const start = await d.httpFetch('/api/v1/git/device', {
      token: first.token,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        accepted: true,
        termsVersion: TERMS.gitlab.version,
        label: 'separate',
        host: 'gitlab.example.com',
        hostType: 'gitlab',
        clientId: 'app',
      }),
    });
    assert.equal(start.status, 403);
  });

  it('goes on with a sign-in whose person confirmed with the passkey meanwhile', async () => {
    const olive = await d.services.people.create({
      name: 'Olive',
      roles: ['owner'],
    });
    const { post, confirm } = await ownerSession(d, olive.id);
    const other = await ownerSession(d, olive.id);
    await d.services.settings.update('instance', {
      publicUrl: 'https://hive.example',
    });
    /**
     * Starts a sign-in.
     *
     * @param {string} path - Its route
     * @param {string} kind - The kind of host
     * @param {Record<string, unknown>} input - What the host needs
     * @returns {Promise<any>} The started sign-in.
     */
    const start = async (path, kind, input) => {
      const terms = await post('/integrations/terms/challenge', { kind });
      const { challengeId, termsVersion } = terms.body;
      const started = await post(path, {
        accepted: true,
        challengeId,
        termsVersion,
        clientId: 'app',
        ...input,
      });
      assert.ok(started.status < 300, JSON.stringify(started.body));

      return started.body;
    };
    const device = await start('/git/device', 'gitlab', {
      label: 'device',
      host: 'gitlab.example.com',
      hostType: 'gitlab',
    });
    const { url } = await start('/git/hosts/oauth', 'gitea', {
      label: 'browser',
      baseUrl: 'https://git.example.com',
      selection: { profile: 'read' },
    });
    const poll = `/git/device/${device.id}/poll`;
    const answer = {
      state: new URL(url).searchParams.get('state'),
      code: 'provider-code',
    };
    await confirm();
    const foreign = await other.post('/git/hosts/oauth/finish', answer);
    assert.equal(foreign.status, 404);
    const foreignPoll = await other.post(poll);
    assert.equal(foreignPoll.status, 404);
    const polled = await post(poll);
    assert.equal(polled.status, 200, JSON.stringify(polled.body));
    // The fake host gives no token for it, so the sign-in itself was found.
    const finished = await post('/git/hosts/oauth/finish', answer);
    assert.match(JSON.stringify(finished.body), /could not complete OAuth/);
    await d.services.settings.update('instance', { publicUrl: null });
  });

  it("draws a device sign-in's link as a QR code for the one who started it, never cached", async () => {
    const gitlabReview = await acknowledge(d, 'gitlab');
    const started = await call('/git/device', {
      method: 'POST',
      body: {
        ...gitlabReview,
        label: 'lab',
        host: 'gitlab.example.com',
        hostType: 'gitlab',
        clientId: 'app',
      },
    });
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const path = `/api/v1/git/device/${started.body.id}/qr`;
    const own = await d.adminFetch(path);
    assert.equal(own.status, 200);
    assert.equal(own.headers.get('cache-control'), 'no-store');
    const drawn = await own.json();
    // The link that holds the code, when the host gives one.
    const complete =
      'https://gitlab.example.com/oauth/device?user_code=ABCD1234';
    const svg = await drawQr(complete, 'svg');
    assert.deepEqual(drawn, { url: complete, svg });
    const terminal = await call(
      `/git/device/${started.body.id}/qr?format=terminal`
    );
    assert.match(terminal.body.terminal, /▄/);

    const other = await d.services.tokens.create({
      label: 'another-admin',
      role: 'admin',
    });
    const foreign = await d.httpFetch(path, { token: other.token });
    assert.equal(foreign.status, 404);
    assert.equal(foreign.headers.get('cache-control'), 'no-store');

    await call(`/git/device/${started.body.id}`, { method: 'DELETE' });
    const ended = await d.adminFetch(path);
    assert.equal(ended.status, 409);

    // Another site, and a subdomain on another port of the account's host.
    for (const { label, on, shown } of [
      { label: 'odd', on: 'git.example.net', shown: /elsewhere/ },
      { label: 'sub', on: 'git.example.org', shown: /login\.git|8443/ },
    ]) {
      const githubReview = await acknowledge(d, 'github');
      const device = await call('/git/device', {
        method: 'POST',
        body: {
          ...githubReview,
          label,
          host: on,
          hostType: 'github',
          clientId: 'app',
        },
      });
      assert.equal(device.status, 400, on);
      assert.doesNotMatch(JSON.stringify(device.body), shown);
    }
  });

  it('gives gh in jobs only short-lived tokens', async () => {
    const refused = await call('/git/mappings/web', {
      method: 'PUT',
      body: { account: 'pat', tools: true },
    });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.error.code, 'E_INVALID');
    assert.match(
      refused.body.error.message,
      /GitHub App, or a GitLab token .*: pat is a personal access token/
    );
    const deploy = await call('/git/mappings/web', {
      method: 'PUT',
      body: { account: 'deploy', tools: true },
    });
    assert.match(deploy.body.error.message, /deploy is an SSH key/);
    const none = await call('/git/mappings/web', {
      method: 'PUT',
      body: { tools: true },
    });
    assert.equal(none.status, 400, 'no account at all mints nothing');
    assert.match(
      none.body.error.message,
      /no account is mapped, and github\.com has no default account/
    );
    for (const path of ['/git/accounts/pat', '/git/mappings/web']) {
      const byName = await call(path, { method: 'DELETE' });
      assert.equal(byName.status, 404);
    }
    const pat = await call('/git/accounts/pat', {
      method: 'PATCH',
      body: { isDefault: true },
    });
    assert.equal(pat.status, 200, JSON.stringify(pat.body));
    const viaDefault = await call('/git/mappings/web', {
      method: 'PUT',
      body: { tools: true },
    });
    assert.equal(
      viaDefault.status,
      400,
      "the host default's method is checked when the mapping names none"
    );
    assert.match(viaDefault.body.error.message, /pat is a personal/);
    const review = await acknowledge(d, 'github');
    const app = await call('/git/accounts', {
      method: 'POST',
      body: {
        ...review,
        label: 'app',
        host: 'github.com',
        method: 'github-app',
        appId: '1',
        secret: APP_KEY,
      },
    });
    assert.equal(app.status, 201);
    const bot = await d.services.git.defaultProfile('github.com');
    assert.equal(bot?.profile.name, 'bot');
    const mapped = await call('/git/mappings/web', {
      method: 'PUT',
      body: {
        account: 'app',
        profile: bot?.profile.id,
        tools: true,
      },
    });
    assert.equal(mapped.status, 200);
    assert.equal(mapped.body.tools, true);
    const listed = await call('/git/mappings');
    assert.equal(listed.body.projects[0].accountFrom, 'mapping');
    assert.equal(listed.body.projects[0].sourceKind, 'git');
    assert.deepEqual(listed.body.projects[0].jobTools, {
      cli: 'gh',
      reason: null,
      fix: null,
    });
  });

  it('says per account what gh or glab its jobs can get, as its last test found', async () => {
    const review = await acknowledge(d, 'gitlab');
    const lab = await call('/git/accounts', {
      method: 'POST',
      body: {
        ...review,
        label: 'lab',
        host: 'gitlab.com',
        method: 'token',
        secret: 'glpat-x',
      },
    });
    assert.equal(lab.status, 201);
    assert.deepEqual(lab.body.jobTools, {
      cli: 'glab',
      reason: null,
      fix: null,
    });
    const overview = await call('/git');
    const byLabel = Object.fromEntries(
      overview.body.accounts.map((/** @type {any} */ item) => [
        item.label,
        item.jobTools.cli,
      ])
    );
    assert.deepEqual(byLabel, {
      app: 'gh',
      deploy: null,
      lab: 'glab',
      pat: null,
    });

    await d.services.git.recordAccountCheck(lab.body.id, {
      check: {
        status: 'ok',
        at: 1,
        detail: 'as octo',
        scopes: ['read_api', 'write_repository'],
      },
    });
    const listed = await call('/git/accounts');
    const tested = listed.body.accounts.find(
      (/** @type {any} */ item) => item.label === 'lab'
    );
    assert.match(tested.jobTools.reason, /without the api scope/);
    assert.equal(tested.jobTools.fix, 'grant');
    const docs = await d.services.projects.create({
      name: 'docs',
      sourceKind: 'git',
      source: 'https://gitlab.com/acme/docs.git',
    });
    const refused = await call('/git/mappings/docs', {
      method: 'PUT',
      body: { account: 'lab', tools: true },
    });
    assert.equal(refused.status, 400);
    assert.match(refused.body.error.message, /lab's last test .* api scope/);
    const plain = await call('/git/mappings/docs', {
      method: 'PUT',
      body: { account: 'lab', tools: false },
    });
    assert.equal(plain.status, 200, 'without gh/glab the account maps');
    const rows = await call('/git/mappings');
    const row = rows.body.projects.find(
      (/** @type {any} */ item) => item.projectId === docs.id
    );
    assert.equal(row.tools, false);
    assert.equal(row.jobTools.fix, 'grant', 'what it would get, asked or not');
    await d.services.projects.remove(docs.id);
  });

  for (const hostType of /** @type {const} */ (['gitlab', 'github'])) {
    it(`keeps a legacy ${hostType} tools mapping editable after grant inspection`, async () => {
      const project = await d.services.projects.create({
        name: 'legacy-tools',
        sourceKind: 'git',
        source: `https://${hostType}.com/acme/legacy.git`,
      });
      const account = await d.services.git.createAccount({
        label: 'legacy-tools',
        host: `${hostType}.com`,
        hostType,
        ...(hostType === 'github'
          ? {
              method: /** @type {const} */ ('github-app'),
              appId: '4',
              secret: APP_KEY,
            }
          : { method: /** @type {const} */ ('token'), secret: 'legacy-token' }),
      });
      const body = { account: account.id, tools: true };
      const original = await call('/git/mappings/legacy-tools', {
        method: 'PUT',
        body,
      });
      assert.equal(original.status, 200);
      const report = await call(`/git/accounts/${account.id}/verify-grants`, {
        method: 'POST',
      });
      assert.equal(report.status, 200);
      const saved = await call('/git/mappings/legacy-tools', {
        method: 'PUT',
        body,
      });
      assert.equal(saved.status, 200);
      assert.equal(saved.body.tools, true);
      await d.services.projects.remove(project.id);
      await d.services.git.removeAccount(account.id);
    });
  }

  it('never sends a stored token to a new API URL', async () => {
    const account = await d.services.git.createAccount({
      label: 'moving',
      host: 'gitlab.com',
      hostType: 'gitlab',
      method: 'token',
      secret: 'glpat-stored',
    });
    const path = `/git/accounts/${account.id}`;
    const apiUrl = 'https://new.example.net/api/v4';

    /**
     * Tests the account with its stored token.
     *
     * @returns {Promise<Set<string>>} Where the token went, by origin
     */
    const tokenSentTo = async () => {
      const seen = host.calls.length;
      const tested = await call(`${path}/test`, { method: 'POST' });
      assert.equal(tested.status, 200);
      return new Set(
        host.calls
          .slice(seen)
          .map(
            ({ url, headers }) =>
              `${new URL(url).origin} ${headers.authorization}`
          )
      );
    };

    const moving = await call(path, { method: 'PATCH', body: { apiUrl } });
    const afterRefusal = await tokenSentTo();
    assert.deepEqual(
      [...afterRefusal],
      ['https://gitlab.com Bearer glpat-stored']
    );
    assert.equal(moving.status, 400);
    assert.match(moving.body.error.message, /enter its token or key again/);

    const moved = await call(path, {
      method: 'PATCH',
      body: { apiUrl, secret: 'glpat-entered' },
    });
    assert.equal(moved.status, 200);
    assert.equal(moved.body.lastCheck, null);
    const afterMove = await tokenSentTo();
    assert.deepEqual(
      [...afterMove],
      ['https://new.example.net Bearer glpat-entered']
    );
    await d.services.git.removeAccount(account.id);
  });

  it("refuses gh/glab where the account isn't used, or is another host's", async () => {
    const elsewhere = await call('/git/mappings/web', {
      method: 'PUT',
      body: { account: 'lab', tools: true },
    });
    assert.equal(elsewhere.status, 400);
    assert.match(
      elsewhere.body.error.message,
      /lab is an account on gitlab\.com, and the repository is on github\.com/
    );
    const local = await d.services.projects.create({
      name: 'local',
      sourceKind: 'path',
      source: d.home,
    });
    const folder = await call('/git/mappings/local', {
      method: 'PUT',
      body: { account: 'app', tools: true },
    });
    assert.equal(folder.status, 400);
    assert.match(folder.body.error.message, /has no remote repository/);
    await d.services.projects.remove(local.id);
    const web = await call('/git/mappings');
    assert.equal(web.body.projects.length, 1);
    assert.equal(web.body.projects[0].tools, true, 'refusals change nothing');
  });

  it('signs for a running read-write job with its own token only, and serves doctor', async () => {
    const job = await d.services.queue.enqueue(
      { project: 'web', title: 'sign', prompt: 'x', provider: 'claude' },
      { by: 'test' }
    );
    await d.services.nodes.register({
      id: 'n_signer',
      name: 'signer',
      role: 'satellite',
      version: '1',
    });
    const leased = await d.services.queue.lease({
      nodeId: 'n_signer',
      noFileProjects: true,
    });
    assert.equal(leased?.id, job.id);
    const agent = await d.services.tokens.create({
      label: 'job',
      role: 'agent',
      scope: `job:${job.id}`,
    });
    const data = Buffer.from('tree 0\n').toString('base64');
    const signed = await d.httpFetch('/api/v1/git/sign', {
      method: 'POST',
      token: agent.token,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'ssh', data }),
    });
    assert.equal(signed.status, 200);
    const body = await signed.json();
    assert.match(body.signature, /BEGIN SSH SIGNATURE/);
    const own = await d.httpFetch('/api/v1/git/sign', {
      method: 'POST',
      token: agent.token,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        format: 'ssh',
        data,
        leaseToken: leased?.leaseToken,
      }),
    });
    assert.equal(own.status, 200, "the executor's own commit sends its lease");
    const rows = await d.services.audit.list({ action: 'git.sign' });
    assert.equal(rows.length, 2);
    for (const row of rows) {
      const signedData = /** @type {Record<string, unknown>} */ (row.data);
      assert.equal(signedData.jobId, job.id);
      assert.match(String(signedData.sha256), /^[0-9a-f]{64}$/);
    }
    const other = await d.httpFetch('/api/v1/git/sign', {
      method: 'POST',
      token: agent.token,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobId: 'j_other', format: 'ssh', data }),
    });
    assert.equal(other.status, 403);
    const observer = await d.services.tokens.create({
      label: 'obs',
      role: 'observer',
    });
    const denied = await d.httpFetch('/api/v1/git/sign', {
      method: 'POST',
      token: observer.token,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'ssh', data }),
    });
    assert.equal(denied.status, 403);

    const readOnly = await d.services.queue.enqueue(
      {
        project: 'web',
        title: 'ro',
        prompt: 'x',
        provider: 'claude',
        mode: 'ro',
      },
      { by: 'test' }
    );
    const roLeased = await d.services.queue.lease({ nodeId: 'n_signer' });
    assert.equal(roLeased?.id, readOnly.id);
    const roAgent = await d.services.tokens.create({
      label: 'ro',
      role: 'agent',
      scope: `job:${readOnly.id}`,
    });
    const roSigned = await d.httpFetch('/api/v1/git/sign', {
      method: 'POST',
      token: roAgent.token,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'ssh', data }),
    });
    assert.equal(roSigned.status, 403, 'a read-only job signs nothing');
    await d.services.queue.complete(
      readOnly.id,
      String(roLeased?.leaseToken),
      {}
    );

    await d.services.queue.complete(job.id, String(leased?.leaseToken), {});
    const ended = await d.httpFetch('/api/v1/git/sign', {
      method: 'POST',
      token: agent.token,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'ssh', data }),
    });
    assert.equal(ended.status, 401, "an ended job's token signs nothing");

    const doctor = await call('/git/doctor');
    assert.ok(
      doctor.body.checks.some(
        (/** @type {any} */ check) => check.label === 'git profile bot'
      )
    );
  });

  it("hands a satellite the primary's grant for a job it holds, and revokes it", async () => {
    const node = await d.services.tokens.create({ label: 'sat', role: 'node' });
    const client = createRemoteQueueClient({
      primaryUrl: d.url,
      token: node.token,
    });
    await client.join({
      nodeId: 'n_gitsat',
      name: 'sat',
      labels: [],
      capacity: 1,
      version: VERSION,
    });
    assert.equal(client.supports('git-grants'), true);
    await d.services.queue.enqueue(
      { project: 'web', title: 'sat', prompt: 'x', provider: 'claude' },
      { by: 'test' }
    );
    const leased = await client.lease({ capacity: 1 });
    assert.ok(leased);
    const grant = /** @type {any} */ (
      await client.gitGrant(leased.id, leased.leaseToken, 'job')
    );
    assert.deepEqual(grant.identity, { name: 'Bot', email: 'bot@example.com' });
    assert.equal(grant.signing.kind, 'ssh');
    assert.equal(grant.transport.password, 'ghs_job');
    assert.equal(grant.tools, null);
    assert.equal(grant.checkedLater, true);
    const released = await client.gitRelease(leased.id, leased.leaseToken);
    assert.equal(released.revoked, 1);
    await assert.rejects(
      client.gitGrant('j_notmine', leased.leaseToken, 'job')
    );
  });

  it('grants a push to writable jobs only', async () => {
    const node = await d.services.tokens.create({
      label: 'reader',
      role: 'node',
    });
    const client = createRemoteQueueClient({
      primaryUrl: d.url,
      token: node.token,
    });
    await client.join({
      nodeId: 'n_gitreader',
      name: 'reader',
      labels: [],
      capacity: 1,
      version: VERSION,
    });
    await d.services.queue.enqueue(
      {
        project: 'web',
        title: 'read',
        prompt: 'x',
        provider: 'claude',
        mode: 'ro',
      },
      { by: 'test' }
    );
    const leased = await client.lease({ capacity: 1 });
    assert.ok(leased);
    await client.gitGrant(leased.id, leased.leaseToken, 'job');
    await assert.rejects(
      client.gitGrant(leased.id, leased.leaseToken, 'push'),
      /writable/
    );
    await d.services.queue.cancel(leased.id, { by: 'test' });
  });

  it('tells a satellite the shorter checks its job may run', async () => {
    const node = await d.services.tokens.create({
      label: 'list',
      role: 'node',
    });
    const client = createRemoteQueueClient({
      primaryUrl: d.url,
      token: node.token,
    });
    await client.join({
      nodeId: 'n_list',
      name: 'list',
      labels: [],
      capacity: 1,
      version: VERSION,
    });
    const jobChecks = [['npm', 'run', 'test:changed']];
    await d.services.projects.create({
      name: 'listed',
      sourceKind: 'git',
      source: 'https://git.example.com/acme/listed.git',
      defaultBranch: 'main',
      pushBranches: true,
      providerOverrides: {
        mergeQueue: { enabled: true, checks: [['npm', 'test']], jobChecks },
      },
    });
    await d.services.queue.enqueue(
      { project: 'listed', title: 'work', prompt: 'x', provider: 'claude' },
      { by: 'test' }
    );
    const leased = await client.lease({ capacity: 1 });
    assert.ok(leased);
    const grant = await client.gitGrant(leased.id, leased.leaseToken, 'job');
    assert.deepEqual(grant.jobChecks, jobChecks);
    await d.services.queue.cancel(leased.id, { by: 'test' });
  });

  it('marks a managed credential grant private and requires the bound satellite lease', async () => {
    const project = await d.services.projects.create({
      name: 'managed-private',
      sourceKind: 'git',
      source: 'https://github.com/acme/private.git',
    });
    const account = await d.services.git.createAccount(
      {
        host: 'github.com',
        hostType: 'github',
        label: 'managed-private',
        method: 'token',
        secret: 'opaque-managed-token',
      },
      {
        auth: 'classic',
        baseUrl: 'https://github.com',
        selection: { code: 'write' },
        needs: {},
        requestedAt: null,
        inspection: {
          login: 'bot',
          grants: [],
          scopes: ['repo'],
          expiresAt: null,
          verifiedAt: Date.now(),
          organizations: null,
          repositories: 1,
        },
      }
    );
    await d.services.git.setMapping(project.id, { accountId: account.id });
    const nodeId = 'n_gitmanaged';
    const node = await d.services.tokens.create({
      label: 'git-managed',
      role: 'node',
    });
    const client = createRemoteQueueClient({
      primaryUrl: d.url,
      token: node.token,
    });
    await client.join({
      nodeId,
      name: 'git-managed',
      labels: [],
      capacity: 1,
      version: VERSION,
    });
    const job = await d.services.queue.enqueue(
      {
        project: project.name,
        title: 'Private checkout',
        prompt: 'x',
        provider: 'claude',
      },
      { by: 'test' }
    );
    const leased = await client.lease({ capacity: 1 });
    assert.equal(leased?.id, job.id);
    const headers = {
      authorization: `Bearer ${node.token}`,
      'content-type': 'application/json',
      'x-vespiary-node': nodeId,
    };
    const grantUrl = `${d.url}/api/v1/cluster/git/grant`;
    const wrongLease = await fetch(grantUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jobId: job.id,
        leaseToken: 'invalid-lease-token',
        purpose: 'job',
      }),
    });
    assert.equal(wrongLease.status, 409);
    const denied = await wrongLease.text();
    assert.doesNotMatch(denied, /opaque-managed-token/);
    const response = await fetch(grantUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jobId: job.id,
        leaseToken: leased?.leaseToken,
        purpose: 'job',
      }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const grant = await response.json();
    assert.equal(grant.transport.password, 'opaque-managed-token');
    assert.ok(leased);
    await assert.rejects(client.gitPublications(job.id, 'invalid-lease-token'));
    const evidence = await client.gitPublications(job.id, leased.leaseToken);
    assert.deepEqual(evidence, {
      key: hash('sha256', JSON.stringify([project.id, project.source])),
      moves: [],
    });
    const accounts = await call('/git/accounts');
    assert.doesNotMatch(JSON.stringify(accounts.body), /opaque-managed-token/);
    await d.services.queue.cancel(job.id, { by: 'test' });
    await d.services.projects.remove(project.id);
    await d.services.git.removeAccount(account.id);
  });

  it('releases cancelled satellite grants only for the owning attempt', async () => {
    const node = await d.services.tokens.create({
      label: 'retry',
      role: 'node',
    });
    const client = createRemoteQueueClient({
      primaryUrl: d.url,
      token: node.token,
    });
    await client.join({
      nodeId: 'n_retry',
      name: 'retry',
      labels: [],
      capacity: 1,
      version: VERSION,
    });
    const actor = { by: 'test' };
    await d.services.queue.enqueue(
      { project: 'web', title: 'retry', prompt: 'x', provider: 'claude' },
      actor
    );
    const first = await client.lease({ capacity: 1 });
    assert.ok(first);
    const { id, leaseToken } = first;
    await client.markRunning(id, leaseToken);
    await client.gitGrant(id, leaseToken, 'job');
    await d.services.queue.cancel(id, actor);
    await assert.rejects(client.gitGrant(id, leaseToken, 'job'));
    const cancelled = await client.gitRelease(id, leaseToken);
    assert.equal(cancelled.revoked, 1);
    await d.services.queue.retry(id, actor);
    const next = await client.lease({ capacity: 1 });
    assert.equal(next?.id, id);
    assert.ok(next);
    await client.gitGrant(id, next.leaseToken, 'job');
    const stale = await client.gitRelease(id, leaseToken);
    assert.equal(stale.revoked, 0);
    const current = await client.gitRelease(id, next.leaseToken);
    assert.equal(current.revoked, 1);
  });

  it("carries a satellite's grant and release over its tunnel without closing it", async () => {
    const hub = /** @type {any} */ (getTunnelHub(d.daemon.ctx));
    const node = await d.services.tokens.create({ label: 'tun', role: 'node' });
    const tunnel = createTunnelClient({ primaryUrl: d.url, token: node.token });
    const client = createRemoteQueueClient({
      primaryUrl: d.url,
      token: node.token,
      tunnel,
    });
    await client.join({
      nodeId: 'n_gittun',
      name: 'tun',
      labels: [],
      capacity: 1,
      version: VERSION,
    });
    tunnel.start({
      nodeId: 'n_gittun',
      log: createLogger({ level: 'silent' }),
      retryMinMs: 20,
      handlers: /** @type {any} */ ({}),
    });
    try {
      await waitUntil(() => hub.connected('n_gittun'), { what: 'the tunnel' });
      await d.services.queue.enqueue(
        { project: 'web', title: 'tun', prompt: 'x', provider: 'claude' },
        { by: 'test' }
      );
      const leased = await client.lease({ capacity: 1 });
      assert.ok(leased);
      const callsBefore = host.calls.length;
      const grant = /** @type {any} */ (
        await client.gitGrant(leased.id, leased.leaseToken, 'job')
      );
      assert.equal(grant.transport.password, 'ghs_job');
      const released = await client.gitRelease(leased.id, leased.leaseToken);
      assert.equal(released.revoked, 1);
      assert.ok(host.calls.length > callsBefore);
      assert.equal(tunnel.connected(), true, 'the tunnel stays up');
      assert.equal(hub.connected('n_gittun'), true);
      const heartbeat = await client.heartbeat(leased.id, leased.leaseToken);
      assert.ok(heartbeat.leaseExpiresAt > 0);
    } finally {
      await tunnel.stop();
    }
  });

  it('signs an account in with gh on the node, and removes its login with it', async () => {
    const review = await acknowledge(d, 'github');
    const started = await call('/git/device', {
      method: 'POST',
      body: {
        ...review,
        label: 'cli-me',
        host: 'github.com',
        method: 'cli',
      },
    });
    assert.equal(started.status, 201, JSON.stringify(started.body));
    assert.equal(started.body.userCode, 'DC28-BD97');
    const qr = await call(`/git/device/${started.body.id}/qr`);
    assert.equal(qr.body.url, 'https://github.com/login/device');

    let session = started.body;
    await waitUntil(
      async () => {
        const polled = await call(`/git/device/${started.body.id}/poll`, {
          method: 'POST',
        });
        session = polled.body;

        return session.state !== 'waiting';
      },
      { what: 'the gh sign-in' }
    );
    assert.equal(session.state, 'done', session.detail);
    const listed = await call('/git/accounts');
    const account = listed.body.accounts.find(
      (/** @type {any} */ item) => item.id === session.accountId
    );
    assert.equal(account.method, 'cli');
    assert.equal(account.hasSecret, true);
    assert.doesNotMatch(JSON.stringify(listed.body), /gho_fake_token_1/);

    const patched = await call(`/git/accounts/${account.id}`, {
      method: 'PATCH',
      body: { secret: 'ghp_other' },
    });
    assert.equal(patched.status, 400);
    assert.match(patched.body.error.message, /sign it in again/);

    const root = join(d.home, 'git', 'cli-logins');
    const held = await readdir(root);
    assert.equal(held.length, 1);
    const removed = await call(`/git/accounts/${account.id}`, {
      method: 'DELETE',
    });
    assert.equal(removed.status, 204);
    const afterRemoval = await readdir(root);
    assert.deepEqual(afterRemoval, []);
  });
});
