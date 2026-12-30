import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { defaultSettings } from '#config/settings.mjs';
import { checkProtection } from '#executor/push.mjs';
import { testAccount } from '#git/checks.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { createTestServices } from '#test/services.mjs';

import { targetOf } from '../adapters.mjs';
import { projectClient } from '../project-api.mjs';
import { deliverNativePull, readNativePull } from '../pull-delivery.mjs';
import { createManagedAccount } from '../sign-in.mjs';

/** @import { Job, Project } from '#services/types.d.ts' */

const commit = 'a'.repeat(40);
const branch = 'vespiary/job-1';

/**
 * Simulate a published branch on each host and exercise the native API.
 * @param {'gitlab'|'gitea'} kind - Host provider
 * @param {boolean} denied - Reject mutations with a permission error
 */
const deliver = async (kind, denied) => {
  await using fixture = await createTestServices();
  const baseUrl = `https://${kind}.example.test/forge`;
  const lab = kind === 'gitlab';
  const repo = lab ? 'group/team/project' : 'team/project';
  const { host, apiUrl } = targetOf({ kind, baseUrl });
  const ref = `${apiUrl}${lab ? `/projects/${encodeURIComponent(repo)}` : `/repos/${repo}`}`;
  const root = `${ref}${lab ? '/merge_requests' : '/pulls'}`;
  const open = lab
    ? {
        iid: 12,
        sha: commit,
        source_branch: branch,
        target_branch: 'main',
        source_project_id: 1,
        target_project_id: 1,
        state: 'opened',
      }
    : {
        number: 12,
        head: { ref: branch, repo_id: 1 },
        base: { repo_id: 1, ref: 'main' },
        state: 'open',
        merged: false,
      };
  const merged = lab
    ? { ...open, state: 'merged' }
    : { ...open, state: 'closed', merged: true };
  const fake = createFakeHost({
    [`GET ${apiUrl}/user`]: {
      body: { login: 'release-bot', username: 'release-bot' },
    },
    [`GET ${apiUrl}/personal_access_tokens/self`]: {
      body: { scopes: ['api'] },
    },
    [`GET ${ref}${lab ? '/repository/branches/' : '/branches/'}${encodeURIComponent(branch)}`]:
      {
        body: { commit: { id: commit, message: 'Publish release' } },
      },
    [`GET ${ref}`]: {
      body: { permissions: { project_access: { access_level: 40 } } },
    },
    [`GET ${ref}/${lab ? 'protected_branches' : 'branch_protections'}`]: {
      body: [],
    },
    [`GET ${root}`]: ({ url }) => {
      if (lab) {
        return {
          body: [
            { ...open, target_branch: 'old', iid: 13 },
            { ...open, source_project_id: null, iid: 42, state: 'closed' },
          ],
        };
      }
      const page = Number(new URL(url).searchParams.get('page'));
      const state = Array.from({ length: 50 }, (_, index) => ({
        ...open,
        number: page * 50 + index,
        head: { ref: 'historical-branch', repo_id: 1 },
        state: 'closed',
      }));
      return {
        body:
          page <= 11
            ? state
            : [{ ...open, number: 13, base: { repo_id: 1, ref: 'old' } }],
      };
    },
    [`POST ${root}`]: ({ body }) => {
      assert.equal(body[lab ? 'source_branch' : 'head'], branch);
      assert.equal(body[lab ? 'target_branch' : 'base'], 'main');
      return denied ? { status: 403 } : { status: 201, body: open };
    },
    [`GET ${root}/12`]: { body: merged },
    [`GET ${root}/12/commits`]: { body: [{ sha: commit }] },
  });
  const deps = {
    services: fixture.services,
    clock: fixture.clock,
    host: { fetch: fake.fetch, now: fixture.clock.now.bind(fixture.clock) },
  };
  const account = await createManagedAccount(deps, {
    host,
    label: 'account',
    hostType: kind,
    method: 'token',
    secret: 'pasted-token',
    generate: false,
    isDefault: false,
    permissions: { baseUrl, auth: 'pat', selection: { profile: 'read' } },
  });
  const source = `${baseUrl}/${repo}.git`;
  await checkProtection(
    {
      url: source,
      branch,
      exists: false,
      protection: { type: kind, api: apiUrl, baseUrl, method: 'token' },
      account: {
        kind: 'https',
        host,
        username: 'bot',
        password: 'pasted-token',
        expiresAt: null,
      },
    },
    fake.fetch
  );
  if (lab) {
    const project = await fixture.services.projects.create({
      name: 'nested',
      sourceKind: 'git',
      source,
    });
    await fixture.services.git.setMapping(project.id, {
      accountId: account.id,
    });
    const check = await testAccount(
      { ...deps, home: fixture.paths.home },
      account.id
    );
    assert.equal(check.repos?.[0]?.ok, true);
    assert.equal(check.repos?.[0]?.repo, 'forge/group/team/project');
  }
  const client = await projectClient(deps, account, {
    host,
    path: `forge/${repo}`,
    transport: 'https',
  });
  const args = {
    job: /** @type {Job} */ ({
      id: 'job-1',
      title: 'Release',
    }),
    project: /** @type {Project} */ ({
      defaultBranch: 'main',
    }),
    branch,
    commit,
    options: defaultSettings().gitPolicy.pullRequest,
    publicUrl: null,
  };
  if (denied) {
    await assert.rejects(() => deliverNativePull(client, args), /HTTP 403/);
    const current = await fixture.services.git.getAccount(account.id);
    assert.deepEqual(current.connection?.needs, { pulls: 'write' });
    return;
  }
  const created = await deliverNativePull(client, args);
  assert.partialDeepStrictEqual(created, {
    number: 12,
    branch,
    base: 'main',
    state: 'open',
  });
  const closed = await readNativePull(client, 12);
  assert.partialDeepStrictEqual(closed, {
    number: 12,
    branch,
    base: 'main',
    state: 'merged',
    head: commit,
  });
};

describe('native pull delivery', () => {
  for (const kind of /** @type {const} */ (['gitlab', 'gitea'])) {
    it(`ignores requests targeting another branch on ${kind}`, async () => {
      await deliver(kind, false);
    });
  }
  it('names the last commit of a merged request, not a later push', async () => {
    const late = 'b'.repeat(40);
    const rows = {
      gitlab: {
        iid: 12,
        sha: commit,
        source_branch: branch,
        target_branch: 'main',
        source_project_id: 1,
        target_project_id: 1,
        state: 'merged',
      },
      gitea: {
        number: 12,
        head: { ref: branch, repo_id: 1, sha: late },
        base: { ref: 'main', repo_id: 1 },
        state: 'closed',
        merged: true,
      },
    };
    for (const kind of /** @type {const} */ (['gitlab', 'gitea'])) {
      const client = /** @type {Parameters<typeof deliverNativePull>[0]} */ ({
        kind,
        /**
         * @param {string} path - Repository resource
         * @returns {Promise<{ status: number;
         * headers: Headers;
         * body: unknown;
         * }>}
         */
        request: async path => {
          /** @type {unknown} */
          let body = [rows[kind]];
          if (path.includes('/branches/')) {
            body = { commit: { id: late, message: 'Late' } };
          } else if (path === '/pulls/12/commits?limit=1') {
            body = [{ sha: commit }];
          }
          return { status: 200, headers: new Headers(), body };
        },
      });
      const pull = await deliverNativePull(client, {
        branch,
        commit: late,
        publicUrl: null,
        job: /** @type {Job} */ ({ id: 'j' }),
        project: /** @type {Project} */ ({
          defaultBranch: 'main',
        }),
        options: defaultSettings().gitPolicy.pullRequest,
      });
      assert.equal(pull.state, 'merged');
      assert.equal(pull.head, commit, kind);
    }
  });
  it('marks a denied pull request operation for re-authorization', async () => {
    await deliver('gitlab', true);
  });
});
