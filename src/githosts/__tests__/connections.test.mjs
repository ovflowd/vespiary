import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { apiCredential } from '#git/credentials.mjs';
import { createDeviceFlows } from '#git/device.mjs';
import { doctorChecks } from '#git/doctor.mjs';
import { hostDeps } from '#git/host-deps.mjs';
import { accountView } from '#git/job-tools.mjs';
import { gitIntegrations } from '#integrations/kinds/git.mjs';
import { notifications } from '#services/notifications.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { createTestServices } from '#test/services.mjs';

import { adapters, callHost, presets, targetOf } from '../adapters.mjs';
import {
  plan,
  replacePat,
  validateReplacement,
  verifyConnection,
} from '../connection.mjs';
import {
  discover,
  permissionDenied,
  parseScopes,
  inspect,
} from '../inspection.mjs';
import { addressAllowed, guardedFetch, targetUrl } from '../network.mjs';
import { gitHostNotices } from '../notices.mjs';
import { requestPermission } from '../requests.mjs';
import { createManagedAccount, prepareDevice } from '../sign-in.mjs';

/** @import { HostKind, HostTarget } from '../types.d.ts' */

it('preserves caller headers when setting the GitHub API version', async () => {
  const host = createFakeHost({});
  await callHost(
    host.fetch,
    { kind: 'github', baseUrl: presets.github },
    '/user',
    {
      headers: { accept: 'application/vnd.github.raw+json' },
    }
  );
  assert.equal(
    host.calls[0]?.headers.accept,
    'application/vnd.github.raw+json'
  );
  assert.equal(host.calls[0]?.headers['x-github-api-version'], '2026-03-10');
});

it('probes a private repository listed after a public one', async () => {
  const target = {
    kind: /** @type {const} */ ('github'),
    baseUrl: presets.github,
  };
  const { apiUrl } = targetOf(target);
  const host = createFakeHost({
    [`GET ${apiUrl}/user`]: { body: { login: 'developer' } },
    [`GET ${apiUrl}/user/repos`]: ({ url }) =>
      new URL(url).searchParams.get('page') === '1'
        ? {
            headers: { link: '<ignored>; rel="next"', 'x-total-count': '2' },
            body: [{ full_name: 'team/public', private: false }],
          }
        : { body: [{ full_name: 'team/private', private: true }] },
    [`GET ${apiUrl}/repos/team/private/contents`]: { body: [] },
  });
  const result = await inspect(host.fetch, target, {
    auth: 'fine-grained',
    token: 'github_pat_test',
    selection: { code: 'read' },
    now: NOW,
  });
  assert.equal(result.repositories, 2);
  assert.ok(
    host.calls.some(
      call => call.url === `${apiUrl}/repos/team/private/contents`
    )
  );
});

it('keeps the reported total when a later page fails', async () => {
  const target = {
    kind: /** @type {const} */ ('gitea'),
    baseUrl: 'https://git.example',
  };
  const { apiUrl } = targetOf(target);
  const host = createFakeHost({
    [`GET ${apiUrl}/user`]: { body: { login: 'developer' } },
    [`GET ${apiUrl}/user/repos`]: ({ url }) =>
      new URL(url).searchParams.get('page') === '1'
        ? {
            headers: { 'x-total-count': '40' },
            body: [{ full_name: 'team/public', private: false }],
          }
        : { status: 500, body: {} },
  });
  const result = await inspect(host.fetch, target, {
    auth: 'pat',
    token: 'gitea-test',
    selection: { code: 'read' },
    now: NOW,
  });
  assert.equal(result.repositories, 40);
});

const NOW = Date.UTC(2026, 11, 19);

/**
 * A provider's discovery, identity, token introspection and repository API.
 * @param {HostTarget} target - Host and URL
 * @returns {ReturnType<typeof createFakeHost>} Fake API
 */
const fakeHost = target => {
  const { kind } = target;
  const { apiUrl, baseUrl } = targetOf(target);
  const adapter = adapters[kind];
  const repo = kind === 'gitlab' ? 'division/team/repo' : 'team/repo';
  const oauthScopes = /** @type {Record<string, string>} */ ({});
  if (kind === 'github') {
    oauthScopes['x-oauth-scopes'] = 'repo, read:org, project';
  }
  return createFakeHost({
    [`GET ${apiUrl}${adapter.discovery}`]: {
      headers:
        kind === 'github' ? { 'x-github-enterprise-version': '3.19.0' } : {},
      body: { version: '19.2.0' },
    },
    [`GET ${apiUrl}/user`]: ({ headers }) => {
      if (headers.authorization?.includes('wrong')) {
        return { status: 401 };
      }
      return {
        body: { [adapter.loginKey]: 'developer' },
        headers: oauthScopes,
      };
    },
    [`GET ${apiUrl}${adapter.repositories.split('?')[0]}`]: {
      body: [{ [adapter.pathKey]: repo, private: true }],
    },
    [`GET ${apiUrl}${adapter.organizations}`]: { body: [{ login: 'team' }] },
    [`GET ${apiUrl}/personal_access_tokens/self`]: {
      body: { scopes: ['api'], expires_at: '2027-01-01' },
    },
    [`GET ${baseUrl}/oauth/token/info`]: { body: { scope: 'api' } },
    [`GET ${apiUrl}/repos/team/repo/issues`]: { body: [] },
    [`GET ${apiUrl}/repos/team/repo/actions/tasks`]: { status: 403 },
    [`POST ${baseUrl}${adapter.device?.code}`]: {
      body: {
        device_code: 'secret-device-code',
        user_code: 'ABCD-1234',
        verification_uri: `${baseUrl}/device`,
        expires_in: 900,
      },
    },
    [`POST ${baseUrl}${adapter.device?.token}`]: {
      body: {
        access_token: 'new-access-token',
        refresh_token: 'refresh-token',
        expires_in: 3600,
      },
    },
  });
};

describe('git host connections', () => {
  for (const [status, expected] of /** @type {const} */ ([
    [200, 'granted'],
    [403, 'missing'],
    [500, 'unverified'],
  ])) {
    it(`requires organization evidence for profile access (HTTP ${status})`, async () => {
      const target = {
        kind: /** @type {const} */ ('github'),
        baseUrl: presets.github,
      };
      const { apiUrl } = targetOf(target);
      const fake = createFakeHost({
        [`GET ${apiUrl}/user`]: { body: { login: 'developer' } },
        [`GET ${apiUrl}/user/orgs`]: { status, body: [] },
      });
      const report = await inspect(fake.fetch, target, {
        auth: 'fine-grained',
        selection: { profile: 'read' },
        token: 'github_pat_fake',
        now: NOW,
      });
      assert.equal(report.grants[0].status, expected);
    });
  }

  for (const access of /** @type {const} */ (['read', 'write'])) {
    it(`preserves selected writes when requesting ${access}`, async () => {
      await using fixture = await createTestServices();
      const baseUrl = presets.gitlab;
      const { fetch } = fakeHost({ kind: 'gitlab', baseUrl });
      const deps = {
        services: fixture.services,
        host: { fetch, now: () => NOW },
      };
      const account = await createManagedAccount(deps, {
        host: 'gitlab.com',
        hostType: 'gitlab',
        method: 'token',
        label: 'writer',
        generate: false,
        isDefault: false,
        secret: 'original-token',
        permissions: { baseUrl, auth: 'pat', selection: { code: 'write' } },
      });
      await requestPermission(fixture.services.git, account.id, {
        group: 'code',
        access,
        now: NOW,
      });
      const current = await fixture.services.git.getAccount(account.id);
      assert.equal(current.connection?.needs.code, 'write');
      const updated = await replacePat(
        deps,
        current,
        { code: 'read' },
        'new-token'
      );
      assert.equal(updated.connection?.selection.code, 'write');
      assert.equal(updated.connection?.inspection.grants[0].access, 'write');
    });
  }

  const renewals = ['private', 'public'].flatMap(visibility =>
    [200, 403, 500].map(status => ({ visibility, status }))
  );
  for (const { visibility, status } of renewals) {
    it(`renews confirmed fine-grained writes only after a successful ${visibility} read (HTTP ${status})`, async () => {
      await using fixture = await createTestServices();
      const baseUrl = presets.github;
      const { apiUrl } = targetOf({ kind: 'github', baseUrl });
      const { fetch } = createFakeHost({
        [`GET ${apiUrl}/user`]: { body: { login: 'developer' } },
        [`GET ${apiUrl}/user/repos`]: {
          body: [{ full_name: 'team/repo', private: visibility === 'private' }],
        },
        [`GET ${apiUrl}/repos/team/repo/contents`]: { status, body: [] },
      });
      const deps = {
        services: fixture.services,
        host: { fetch, now: () => NOW },
      };
      const account = await createManagedAccount(deps, {
        host: 'github.com',
        hostType: 'github',
        method: 'token',
        label: 'writer',
        generate: false,
        isDefault: false,
        secret: 'github_pat_original',
        permissions: {
          baseUrl,
          auth: 'fine-grained',
          selection: { code: 'write' },
        },
      });
      const renew = (confirm = false) =>
        replacePat(
          deps,
          account,
          { code: 'write' },
          { token: 'github_pat_new', confirmWrites: confirm }
        );
      await assert.rejects(renew(), /could not verify/);
      if (status === 200) {
        const updated = await renew(true);
        assert.equal(
          updated.connection?.inspection.grants[0].status,
          'unverified'
        );
      } else {
        await assert.rejects(renew(true), /could not verify/);
      }
      const stored = await fixture.services.secrets.resolve(account.secretRef);
      assert.equal(
        stored,
        status === 200 ? 'github_pat_new' : 'github_pat_original'
      );
    });
  }

  for (const kind of /** @type {HostKind[]} */ (Object.keys(adapters))) {
    for (const baseUrl of [
      presets[kind],
      `https://${kind}.example.test:9443/forge`,
    ]) {
      it(`discovers, connects and inspects ${kind} at ${baseUrl}`, async () => {
        await using fixture = await createTestServices();
        const target = { kind, baseUrl };
        const fake = fakeHost(target);
        const deps = {
          services: fixture.services,
          host: hostDeps({ clock: { now: () => NOW } }, fake),
        };
        const report = await discover(fake.fetch, target);
        assert.equal(report.reachable, true);
        assert.equal(report.tls, 'verified');
        const account = await createManagedAccount(deps, {
          host: targetOf(target).host,
          hostType: kind,
          label: 'development',
          method: 'token',
          secret: 'original-token',
          generate: false,
          isDefault: true,
          permissions: {
            baseUrl,
            auth: kind === 'github' ? 'classic' : 'pat',
            selection:
              kind === 'gitea'
                ? { issues: 'read', ci: 'read' }
                : { code: 'write', profile: 'read' },
          },
        });
        assert.equal(account.connection?.inspection.login, 'developer');
        assert.equal(account.connection?.inspection.repositories, 1);
        assert.equal(account.connection?.inspection.organizations, 1);
        if (kind === 'gitea') {
          assert.deepEqual(
            account.connection?.inspection.grants.map(g => g.status),
            ['granted', 'missing']
          );
          assert.deepEqual(account.connection?.needs, { ci: 'read' });
          const defaultAccount = await fixture.services.git.defaultAccount(
            account.host
          );
          assert.equal(defaultAccount, null);
        } else {
          assert.ok(
            account.connection?.inspection.grants.every(
              g => g.status === 'granted'
            )
          );
        }
        const checked = await verifyConnection(deps, account);
        assert.equal(checked.connection?.inspection.verifiedAt, NOW);
        assert.ok(
          !JSON.stringify(checked.connection).includes('original-token')
        );
      });
    }
  }

  for (const auth of /** @type {const} */ ([
    'fine-grained',
    'device',
    'oauth',
    'app',
  ])) {
    it(`requires evidence before replacing a ${auth} credential`, () => {
      /** @type {import('../types.d.ts').Connection} */
      const candidate = {
        auth,
        baseUrl: presets.github,
        selection: { code: 'write' },
        needs: {},
        requestedAt: null,
        inspection: {
          login: 'developer',
          scopes: null,
          repositories: 1,
          organizations: null,
          verifiedAt: NOW,
          expiresAt: null,
          grants: [
            {
              capability: 'code',
              access: 'write',
              status: 'unverified',
              source: 'probe',
            },
          ],
        },
      };
      validateReplacement(candidate);
      assert.throws(
        () => validateReplacement(candidate, candidate.inspection),
        /could not verify/
      );
      candidate.inspection.grants[0].status = 'granted';
      validateReplacement(candidate, candidate.inspection);
    });
  }

  it('uses a read probe for a fine-grained GitHub token', async () => {
    await using fixture = await createTestServices();
    const baseUrl = presets.github;
    const fake = fakeHost({ kind: 'github', baseUrl });
    const account = await createManagedAccount(
      {
        services: fixture.services,
        host: { fetch: fake.fetch, now: () => NOW },
      },
      {
        host: 'github.com',
        hostType: 'github',
        label: 'fine-grained',
        method: 'token',
        secret: 'github_pat_fake',
        generate: false,
        isDefault: false,
        permissions: {
          baseUrl,
          auth: 'fine-grained',
          selection: { issues: 'read', pulls: 'write' },
        },
      }
    );
    const deps = {
      services: fixture.services,
      host: { fetch: fake.fetch, now: () => NOW },
    };
    await assert.rejects(
      () =>
        replacePat(deps, account, { code: 'write' }, 'github_pat_replacement'),
      /could not verify/
    );
    const secret = await fixture.services.secrets.resolve(account.secretRef);
    assert.equal(secret, 'github_pat_fake');
    assert.equal(account.connection?.inspection.scopes, null);
    assert.deepEqual(account.connection?.inspection.grants, [
      {
        capability: 'issues',
        access: 'read',
        status: 'granted',
        source: 'probe',
      },
      {
        capability: 'pulls',
        access: 'write',
        status: 'unverified',
        source: 'probe',
      },
    ]);
  });

  it('retains the old token on failure and records permission and expiry notifications', async () => {
    await using fixture = await createTestServices();
    const baseUrl = presets.gitlab;
    const fake = fakeHost({ kind: 'gitlab', baseUrl });
    const deps = {
      services: fixture.services,
      host: { now: () => NOW, fetch: fake.fetch },
    };
    const account = await createManagedAccount(deps, {
      host: 'gitlab.com',
      hostType: 'gitlab',
      label: 'team',
      method: 'token',
      secret: 'original-token',
      generate: false,
      isDefault: true,
      permissions: { baseUrl, auth: 'pat', selection: { issues: 'read' } },
    });
    await requestPermission(fixture.services.git, account.id, {
      group: 'pulls',
      access: 'write',
      now: NOW,
    });
    const inbox = await notifications(
      fixture.services,
      {
        projectIds: null,
        owner: 'owner',
        admin: true,
      },
      Date.UTC(2026, 11, 28),
      { cursor: 0, limit: 10 }
    );
    assert.ok(
      inbox.items.some(
        item =>
          item.kind === 'account' &&
          item.title.includes('needs more permissions') &&
          item.path.includes(account.id)
      )
    );
    assert.ok(
      inbox.items.some(
        item => item.kind === 'account' && item.title.includes('expires soon')
      )
    );
    const current = await fixture.services.git.getAccount(account.id);
    await assert.rejects(
      () => replacePat(deps, current, { pulls: 'write' }, 'wrong-token'),
      { code: 'E_INVALID' }
    );
    const original = await fixture.services.secrets.resolve(account.secretRef);
    assert.equal(original, 'original-token');
    const changed = await replacePat(
      deps,
      current,
      { pulls: 'write' },
      'new-token'
    );
    assert.deepEqual(changed.connection?.needs, {});
    assert.equal(changed.secretRef, current.secretRef);
    await assert.rejects(
      () => replacePat(deps, current, { pulls: 'write' }, 'stale-token'),
      { code: 'E_CONFLICT' }
    );
    const stored = await fixture.services.secrets.resolve(account.secretRef);
    assert.equal(stored, 'new-token');
  });

  for (const kind of /** @type {const} */ (['github', 'gitlab'])) {
    it(`re-authorizes a ${kind} device connection with the union of scopes`, async () => {
      await using fixture = await createTestServices();
      const baseUrl = `https://${kind}.example.test:9443`;
      const { host } = targetOf({ kind, baseUrl });
      const fake = fakeHost({ kind, baseUrl });
      const deps = {
        services: fixture.services,
        host: { now: () => NOW, fetch: fake.fetch },
      };
      const devices = createDeviceFlows({ ...deps, log: { warn() {} } });
      try {
        const first = await prepareDevice(deps, {
          label: 'team',
          host,
          hostType: kind,
          method: 'oauth',
          clientId: 'client',
          isDefault: true,
          permissions: {
            baseUrl,
            auth: 'device',
            selection: { code: 'write' },
          },
        });
        const started = await devices.start('admin', first);
        const done = await devices.pollNow(started.id, 'admin');
        assert.equal(done.state, 'done');
        assert.ok(done.accountId);
        const next = await prepareDevice(deps, {
          label: 'team',
          host,
          hostType: kind,
          method: 'oauth',
          isDefault: true,
          accountId: done.accountId,
          permissions: {
            baseUrl,
            auth: 'device',
            selection: { projects: 'read' },
          },
        });
        assert.deepEqual(next.connection?.selection, {
          code: 'write',
          projects: 'read',
        });
        const pending = await devices.start('admin', next);
        const replaced = await devices.pollNow(pending.id, 'admin');
        assert.equal(replaced.accountId, done.accountId);
      } finally {
        devices.stop();
      }
    });
  }
});

it('leaves an idle GitLab sign-in alone, renews it on use and says when it is dead', async () => {
  await using fixture = await createTestServices();
  const { services } = fixture;
  const baseUrl = presets.gitlab;
  const fake = fakeHost({ kind: 'gitlab', baseUrl });
  let now = NOW;
  let issued = NOW;
  let dead = false;
  /** @type {typeof fake.fetch} */
  const fetch = async (url, init) => {
    if (url === `${baseUrl}/oauth/token`) {
      if (dead) {
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
      issued = now;
      return Response.json({
        access_token: `token-${issued}`,
        refresh_token: 'refresh-token',
        expires_in: 7200,
      });
    }
    const bearer = new Headers(init?.headers).get('authorization');
    const live = bearer?.endsWith(`-${issued}`) && now < issued + 7200_000;
    return bearer && !live
      ? Response.json({}, { status: 401 })
      : fake.fetch(url, init);
  };
  const deps = { services, host: { now: () => now, fetch } };
  const devices = createDeviceFlows({ ...deps, log: { warn() {} } });
  try {
    const input = await prepareDevice(deps, {
      label: 'team',
      host: 'gitlab.com',
      hostType: 'gitlab',
      method: 'oauth',
      clientId: 'client',
      isDefault: true,
      permissions: { baseUrl, auth: 'device', selection: { code: 'write' } },
    });
    const { id } = await devices.start('admin', input);
    await devices.pollNow(id, 'admin');
  } finally {
    devices.stop();
  }

  const threeHours = 3 * 60 * 60_000;
  now += threeHours;
  const idle = await services.git.getAccount('team');
  assert.ok(idle.expiresAt && idle.expiresAt < now);
  assert.equal(accountView(idle).expiresAt, null);
  /** @type {Parameters<typeof gitHostNotices>[2]} */
  const notices = [];
  await gitHostNotices(services, now, notices);
  assert.equal(notices.length, 0);
  const checks = await doctorChecks(services, now);
  const checked = checks.find(check => check.id === 'git-account-team');
  assert.match(checked?.detail ?? '', /not tested yet/);
  const [listed] = await gitIntegrations.list(services, {
    now,
    tests: new Map(),
  });
  assert.equal(listed.status, 'ok');

  const verified = await verifyConnection(deps, idle);
  assert.deepEqual(verified.connection?.needs, {});
  now += threeHours;
  const credential = await apiCredential(deps, verified);
  assert.equal(credential.token, `token-${now}`);

  now += threeHours;
  dead = true;
  const current = await services.git.getAccount('team');
  const rejected = await verifyConnection(deps, current);
  assert.deepEqual(rejected.connection?.needs, {
    profile: 'read',
    code: 'write',
  });
  await gitHostNotices(services, now, notices);
  assert.match(notices[0].title, /needs more permissions/);
});

describe('git host grants and network policy', () => {
  it('plans native scopes and distinguishes permission errors from rate limits', () => {
    const target = {
      kind: /** @type {const} */ ('github'),
      baseUrl: presets.github,
    };
    const lab = {
      kind: /** @type {const} */ ('gitlab'),
      baseUrl: presets.gitlab,
    };
    assert.deepEqual(
      plan(lab, 'pat', { code: 'write' }).permissions.toSorted(),
      ['read_api', 'write_repository']
    );
    assert.deepEqual(
      plan(lab, 'pat', { code: 'write', pulls: 'write' }).permissions,
      ['api']
    );
    const prepared = plan(target, 'fine-grained', {
      code: 'read',
      pulls: 'read',
    });
    assert.deepEqual(prepared.permissions, [
      'contents=read',
      'pull_requests=read',
    ]);
    assert.match(prepared.patUrl ?? '', /contents=read/);
    assert.throws(() => plan(target, 'classic', { code: 'read' }), {
      code: 'E_INVALID',
    });
    assert.deepEqual(
      parseScopes('api, read_api ,read:user secret-token', 'secret-token'),
      ['api', 'read_api', 'read:user']
    );
    assert.ok(
      permissionDenied({
        status: 401,
        body: null,
        headers: new Headers({
          'www-authenticate': 'Bearer error="insufficient_scope"',
        }),
      })
    );
    assert.ok(
      !permissionDenied({
        status: 403,
        body: null,
        headers: new Headers({ 'x-ratelimit-remaining': '0' }),
      })
    );
  });

  it('blocks metadata and private addresses even when written as mapped IPv6', async () => {
    assert.equal(addressAllowed('git.example.test', '10.20.2.1', []), false);
    assert.equal(
      addressAllowed('git.example.test', '10.20.2.1', ['10.20.0.0/16']),
      true
    );
    assert.equal(
      addressAllowed('git.example.test', 'fd12::2', ['git.example.test']),
      true
    );
    assert.equal(
      addressAllowed('git.example.test', '169.254.169.254', [
        'git.example.test',
        '169.254.0.0/16',
      ]),
      false
    );
    assert.equal(
      addressAllowed('git.example.test', '::ffff:169.254.169.254', [
        'git.example.test',
      ]),
      false
    );
    assert.equal(
      addressAllowed('git.example.test', '100.100.100.200', [
        'git.example.test',
      ]),
      false
    );
    assert.equal(addressAllowed('git.example.test', '8.8.8.8', []), true);
    assert.throws(() => targetUrl('https://user:pass@git.example.test'), {
      code: 'E_INVALID',
    });
    assert.throws(() => targetUrl('http://git.example.test'), {
      code: 'E_INVALID',
    });
    await assert.rejects(() => guardedFetch([])('https://127.0.0.1:1234'), {
      code: 'E_INVALID',
    });
  });
});
