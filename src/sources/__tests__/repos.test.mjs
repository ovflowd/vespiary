import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { scrubText } from '#core/scrub.mjs';

import {
  listBranches,
  listRepos,
  parseLsRemote,
  searchRepos,
} from '../repos.mjs';

/** @import { FetchLike } from '../types.d.ts' */

/**
 * A fetch that answers from a table of path prefixes, recording each call.
 *
 * @param {Record<string, unknown>} routes - Body by path (query included)
 * @returns {{ fetch: FetchLike, calls: { url: string, auth?: string }[] }}
 * The fake and its calls
 */
const fakeFetch = routes => {
  /** @type {{ url: string, auth?: string }[]} */
  const calls = [];

  return {
    calls,
    async fetch(url, init) {
      calls.push({ url, auth: init?.headers?.authorization });
      const path = url.replace(/^https:\/\/[^/]+(?:\/api\/v\d)?/u, '');
      const body = routes[path];

      if (body === undefined) {
        return new Response('{"message":"Not Found"}', { status: 404 });
      }

      return Response.json(body);
    },
  };
};

const pageOf = (/** @type {number} */ count, /** @type {number} */ from) =>
  Array.from({ length: count }, (_, i) => ({
    full_name: `org/repo-${String(from + i).padStart(3, '0')}`,
    default_branch: 'main',
    permissions: { push: i % 2 === 0 },
  }));

describe('repository listing', () => {
  it('keeps passwordless SSH remotes and warns without echoing unsafe entries', async t => {
    const warn = t.mock.method(process, 'emitWarning', () => {});
    const urls = [
      'ssh://git@git.example.org:2222/team/repo.git',
      'ssh://alice@git.example.org/team/repo.git',
      'alice@git.example.org:team/repo.git',
      'ssh://alice:fakePassword@git.example.org/team/repo.git',
      'fakeCredential@git.example.org:team/repo.git',
      'ssh://fakeCredential@git.example.org/team/repo.git',
      'alice:fakePassword@git.example.org:team/repo.git',
      123,
    ];
    const repos = await listRepos(
      {
        base: 'https://git.example.org/api/v4',
        auth: 'Bearer fakeCredential',
        fetch: async () =>
          Response.json(
            urls.map((ssh_url_to_repo, id) => ({
              id,
              path_with_namespace: `team/repo${id}`,
              ssh_url_to_repo,
              http_url_to_repo: 'https://git.example.org/team/repo.git',
            }))
          ),
      },
      'gitlab'
    );
    assert.deepEqual(
      repos.map(repo => repo.sshUrl),
      urls.slice(0, 3)
    );
    assert.ok(warn.mock.callCount());
    assert.doesNotMatch(
      JSON.stringify(warn.mock.calls),
      /fakePassword|fakeCredential/
    );
  });

  it('rejects GitLab clone credentials before caching and masks embedded at signs', async () => {
    const url = 'https://git:fake@opaqueClone@gitlab.com/a/b.git';
    const api = {
      base: 'https://gitlab.com/api/v4',
      auth: 'Bearer opaqueClone',
      fetch: async () =>
        Response.json([
          { id: 1, path_with_namespace: 'a/b', http_url_to_repo: url },
        ]),
    };
    const repos = await listRepos(api, 'gitlab');
    assert.deepEqual(repos, []);
    assert.equal(scrubText(url), 'https://gitlab.com/a/b.git');
  });

  it('reads every page of a GitHub token listing', async () => {
    const fake = fakeFetch({
      '/user/repos?affiliation=owner,collaborator,organization_member&sort=full_name&per_page=100&page=1':
        pageOf(100, 0),
      '/user/repos?affiliation=owner,collaborator,organization_member&sort=full_name&per_page=100&page=2':
        pageOf(3, 100),
    });
    const repos = await listRepos(
      { fetch: fake.fetch, base: 'https://api.github.com', auth: 'Bearer t' },
      'github'
    );
    assert.equal(repos.length, 103);
    assert.equal(repos[0]?.path, 'org/repo-000');
    assert.equal(repos[0]?.canPush, true);
    assert.equal(repos[1]?.canPush, false);
    assert.equal(fake.calls[0]?.auth, 'Bearer t');
  });

  it('reads an App installation, GitLab and Gitea', async () => {
    const fake = fakeFetch({
      '/installation/repositories?per_page=100&page=1': {
        repositories: [{ full_name: 'me/app', default_branch: 'trunk' }],
      },
      '/projects?membership=true&min_access_level=30&order_by=path&sort=asc&per_page=100&page=1':
        [
          {
            id: 7,
            path_with_namespace: 'group/sub/proj',
            default_branch: 'main',
            visibility: 'private',
          },
          { id: 8, path_with_namespace: 'group/open', visibility: 'public' },
        ],
      '/user/repos?limit=100&page=1': [
        { full_name: 'me/forge', permissions: { push: true } },
      ],
      '/user/repos?limit=100&page=2': [],
      '/projects/7/repository/branches?per_page=100&page=1': [
        { name: 'main' },
        { name: 'dev' },
      ],
      '/repos/me/forge/branches?limit=100&page=1': [{ name: 'main' }],
      '/repos/me/forge/branches?limit=100&page=2': [],
    });
    const app = await listRepos(
      { fetch: fake.fetch, base: 'https://api.github.com', auth: 'Bearer i' },
      'github-app'
    );
    assert.deepEqual(
      app.map(repo => [repo.path, repo.defaultBranch]),
      [['me/app', 'trunk']]
    );
    const lab = {
      fetch: fake.fetch,
      base: 'https://gitlab.com/api/v4',
      auth: 'Bearer g',
    };
    const projects = await listRepos(lab, 'gitlab');
    assert.equal(projects[1]?.id, '7');
    assert.equal(projects[0]?.private, false, 'group/open is public');
    assert.equal(projects[1]?.private, true);
    const branches = await listBranches(lab, {
      kind: 'gitlab',
      repo: /** @type {any} */ (projects[1]),
    });
    assert.deepEqual(branches, ['main', 'dev']);
    const tea = {
      fetch: fake.fetch,
      base: 'https://git.example/api/v1',
      auth: 'token x',
    };
    const forge = await listRepos(tea, 'gitea');
    const teaBranches = await listBranches(tea, {
      kind: 'gitea',
      repo: /** @type {any} */ (forge[0]),
    });
    assert.deepEqual(teaBranches, ['main']);
  });

  it('reads past Gitea pages its server cut short', async () => {
    const fake = fakeFetch({
      '/user/repos?limit=100&page=1': pageOf(50, 0),
      '/user/repos?limit=100&page=2': pageOf(50, 50),
      '/user/repos?limit=100&page=3': pageOf(7, 100),
      '/user/repos?limit=100&page=4': [],
    });
    const repos = await listRepos(
      { fetch: fake.fetch, base: 'https://git.example/api/v1', auth: null },
      'gitea'
    );
    assert.equal(repos.length, 107);
  });

  it('reads when each repository last changed, where the host says', async () => {
    const fake = fakeFetch({
      '/user/repos?affiliation=owner,collaborator,organization_member&sort=full_name&per_page=100&page=1':
        [
          {
            full_name: 'org/pushed',
            pushed_at: '2026-12-01T10:00:00Z',
            updated_at: '2026-12-10T10:00:00Z',
          },
          { full_name: 'org/starred', updated_at: '2026-11-02T08:30:00Z' },
          { full_name: 'org/odd', pushed_at: 'yesterday' },
          { full_name: 'org/silent', pushed_at: null },
        ],
      '/projects?membership=true&min_access_level=30&order_by=path&sort=asc&per_page=100&page=1':
        [
          {
            id: 9,
            path_with_namespace: 'group/app',
            last_activity_at: '2026-12-17T09:15:00.000Z',
          },
        ],
    });
    const hub = await listRepos(
      { fetch: fake.fetch, base: 'https://api.github.com', auth: 'Bearer t' },
      'github'
    );
    assert.deepEqual(
      hub.map(repo => [repo.path, repo.updatedAt]),
      [
        ['org/odd', null],
        ['org/pushed', Date.UTC(2026, 11, 1, 10)],
        ['org/silent', null],
        ['org/starred', Date.UTC(2026, 10, 2, 8, 30)],
      ],
      'the last push first, a bad time as none'
    );
    const lab = await listRepos(
      {
        fetch: fake.fetch,
        base: 'https://gitlab.com/api/v4',
        auth: 'Bearer g',
      },
      'gitlab'
    );
    assert.equal(lab[0]?.updatedAt, Date.UTC(2026, 11, 17, 9, 15));
  });

  it('turns host errors and unreadable answers into VespiaryErrors', async () => {
    const fake = fakeFetch({
      '/user/repos?limit=100&page=1': { not: 'a list' },
    });
    const tea = {
      fetch: fake.fetch,
      base: 'https://git.example/api/v1',
      auth: null,
    };
    await assert.rejects(listRepos(tea, 'gitea'), {
      code: 'E_UNAVAILABLE',
      message: /cannot read/,
    });
    await assert.rejects(listRepos(tea, 'github'), {
      code: 'E_INVALID',
      message: 'git.example answered HTTP 404: Not Found',
    });
    const refused = {
      fetch: async () =>
        new Response('token is expired opaqueSecret', {
          status: 401,
          headers: { authorization: 'Bearer opaqueSecret' },
        }),
      base: 'https://git.example/api/v1',
      auth: 'Bearer opaqueSecret',
    };
    await assert.rejects(listRepos(refused, 'gitea'), {
      message: 'git.example answered HTTP 401: token is expired [redacted]',
    });
    const down = {
      fetch: async () => {
        throw new Error('ECONNREFUSED');
      },
      base: 'https://git.example/api/v1',
      auth: null,
    };
    await assert.rejects(listRepos(down, 'gitea'), {
      code: 'E_UNAVAILABLE',
      message: /did not answer: ECONNREFUSED/,
    });
  });

  it('parses ls-remote and searches the cached list', () => {
    const listing = parseLsRemote(
      [
        'ref: refs/heads/main\tHEAD',
        `${'a'.repeat(40)}\tHEAD`,
        `${'b'.repeat(40)}\trefs/heads/main`,
        `${'c'.repeat(40)}\trefs/heads/feature/x`,
        `${'d'.repeat(40)}\trefs/tags/v1`,
      ].join('\n')
    );
    assert.deepEqual(listing, {
      branches: ['feature/x', 'main'],
      defaultBranch: 'main',
    });
    const repos = /** @type {any[]} */ ([
      { path: 'org/web-site', description: 'The marketing site' },
      { path: 'org/api', description: null },
    ]);
    assert.deepEqual(
      searchRepos(repos, 'org SITE').map(repo => repo.path),
      ['org/web-site']
    );
    assert.equal(searchRepos(repos, ' ').length, 2);
  });
});
