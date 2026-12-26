import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { appKey } from '#test/app-key.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { createTestServices } from '#test/services.mjs';

import { accountRepos, gitSources } from '../account-repos.mjs';
import { importGitProject } from '../git-import.mjs';
import { reposQuery } from '../git-routes.mjs';
import { repoBranches } from '../repo-branches.mjs';

/** @import { GitImportDeps } from '../types.d.ts' */

const APP_KEY = appKey();

const API = 'https://api.github.com';

describe('importing from Git accounts', () => {
  /** @type {Awaited<ReturnType<typeof createTestServices>>} */
  let t;

  beforeEach(async () => {
    t = await createTestServices();
  });
  afterEach(() => t.cleanup());

  /**
   * The import dependencies over a fake host.
   *
   * @param {ReturnType<typeof createFakeHost>} host - The fake
   * @returns {GitImportDeps} The dependencies
   */
  const depsWith = host => ({
    services: t.services,
    host: { fetch: host.fetch, now: () => t.clock.now() },
    home: t.paths.home,
  });

  it('keeps listed GitLab projects local without a verified token check', async () => {
    const host = createFakeHost({
      'GET https://gitlab.com/api/v4/projects': {
        body: [
          { id: 7, path_with_namespace: 'team/site', visibility: 'private' },
        ],
      },
    });
    const lab = await t.services.git.createAccount({
      label: 'lab',
      host: 'gitlab.com',
      hostType: 'gitlab',
      method: 'token',
      secret: 'test',
    });
    const project = await importGitProject(depsWith(host), {
      account: 'lab',
      repo: 'team/site',
      name: 'site',
    });
    assert.equal(project.pushBranches, false);
    for (const scope of ['read_repository', 'write_repository']) {
      await t.services.git.recordAccountCheck(lab.id, {
        check: {
          status: 'ok',
          scopes: [scope],
          at: t.clock.now(),
          detail: 'checked',
          missing: [],
          repos: [
            {
              repo: 'team/site',
              ok: true,
              canWrite: true,
              detail: 'developer',
            },
          ],
        },
      });
      const imported = await importGitProject(depsWith(host), {
        account: 'lab',
        repo: 'team/site',
        name: scope,
      });
      assert.equal(imported.pushBranches, scope === 'write_repository');
    }
  });

  it('rejects encoded credentials before caching or importing clone URLs', async () => {
    const url = 'https://github.com/octo/fakeRefresh%2babc%2fdef%3d.git';
    const deps = depsWith(
      createFakeHost({
        [`GET ${API}/user/repos`]: {
          body: [{ full_name: 'octo/site', clone_url: url }],
        },
      })
    );
    await t.services.git.createAccount({
      label: 'pat',
      host: 'github.com',
      hostType: 'github',
      method: 'token',
      secret: 'fakeRefresh+abc/def=',
    });
    const listing = await accountRepos(deps, 'pat');
    assert.deepEqual(listing.repos, []);
    const integration = await t.store.get('SELECT * FROM integration_cache');
    assert.doesNotMatch(JSON.stringify(integration), /fakeRefresh/);
    await assert.rejects(
      importGitProject(deps, {
        account: 'pat',
        repo: 'octo/site',
        name: 'site',
      }),
      /does not reach/
    );
    for (const repo of [
      url,
      url.replaceAll('%', '%25'),
      url.replace('fake', '%66ake'),
      'https://github.com/octo/site%3fkey=fake',
      'ssh://name:fakePassword@github.com/octo/site',
      'https://name%40github.com/octo/site',
    ]) {
      await assert.rejects(
        importGitProject(deps, { account: 'pat', repo, name: 'site' }),
        /unsafe repository URL/
      );
    }
    const projects = await t.store.get('SELECT * FROM projects');
    assert.ok(!projects);
  });

  /** Verify listing, search and pagination against one cache generation and its replacement.
   * @param {GitImportDeps} deps - Host and store
   * @param {ReturnType<typeof createFakeHost>} host - Recorded requests
   * @param {() => number} requests - Listing count */
  const verifyListings = async (deps, host, requests) => {
    const all = await accountRepos(deps, 'pat');
    assert.equal(all.total, 2);
    assert.equal(host.calls[0]?.headers.authorization, 'Bearer github_pat_x');
    const found = await accountRepos(deps, 'pat', { search: 'web' });
    assert.deepEqual(
      found.repos.map(repo => repo.path),
      ['octo/site']
    );
    const page = await accountRepos(deps, 'pat', { search: 'octo', limit: 1 });
    assert.deepEqual(
      [page.repos.map(repo => repo.path), page.matched, page.total],
      [['octo/api'], 2, 2],
      'a limit cuts the matches by path and still counts them'
    );
    const recent = await accountRepos(deps, 'pat', {
      limit: 1,
      sort: 'recent',
    });
    assert.deepEqual(
      [recent.repos.map(repo => repo.path), recent.matched],
      [['octo/site'], 2],
      'sorted by recency before the limit cuts'
    );
    const next = await accountRepos(deps, 'pat', {
      limit: 1,
      sort: 'recent',
      generation: recent.generation,
      after: recent.repos[0]?.path,
    });
    assert.deepEqual(
      next.repos.map(repo => repo.path),
      ['octo/api']
    );
    assert.equal(requests(), 1, 'the listing is cached');
    t.clock.advance(11 * 60_000);
    const restarted = await accountRepos(deps, 'pat', {
      sort: 'recent',
      limit: 1,
      after: recent.repos[0]?.path,
      generation: recent.generation,
    });
    assert.equal(restarted.restarted, true);
    assert.deepEqual(restarted.repos, recent.repos);
    const missing = await accountRepos(deps, 'pat', {
      sort: 'recent',
      limit: 1,
      after: 'gone',
      generation: restarted.generation,
    });
    assert.equal(missing.restarted, true);
    assert.deepEqual(missing.repos, recent.repos);
    assert.equal(requests(), 2, 'a stale listing is fetched again');
    await accountRepos(deps, 'pat', { refresh: true });
    assert.equal(requests(), 3);
  };

  /** Verify branch selection, write access and account mapping.
   * @param {GitImportDeps} deps - Host and store
   * @param {string} accountId - Token account */
  const verifyProjects = async (deps, accountId) => {
    const branches = await repoBranches(deps, 'pat', 'octo/site');
    assert.deepEqual(branches, {
      branches: ['main', 'next'],
      defaultBranch: 'main',
    });

    await assert.rejects(
      importGitProject(deps, {
        account: 'pat',
        repo: 'octo/site',
        name: 'site',
        tools: true,
      }),
      /GitHub App, or a GitLab token .*: pat is a personal access token/
    );
    const before = await t.services.projects.list();
    assert.deepEqual(before, [], 'a refused import creates no project');
    await t.services.git.recordAccountCheck(accountId, {
      check: {
        status: 'ok',
        at: t.clock.now(),
        detail: 'verified',
        missing: [],
        repos: [
          { repo: 'octo/site', ok: true, canWrite: true, detail: 'can push' },
        ],
      },
    });
    const project = await importGitProject(deps, {
      account: 'pat',
      repo: 'octo/site',
      name: 'site',
      branch: 'next',
    });
    assert.equal(project.source, 'https://github.com/octo/site.git');
    assert.equal(project.defaultBranch, 'next');
    assert.equal(project.pushBranches, true);
    const local = await importGitProject(deps, {
      account: 'pat',
      repo: 'octo/site',
      name: 'local',
      pushBranches: false,
    });
    assert.equal(local.pushBranches, false);
    const unknown = await importGitProject(deps, {
      account: 'pat',
      repo: 'octo/api',
      name: 'api',
    });
    assert.equal(unknown.pushBranches, false);
    const mapping = await t.services.git.getMapping(project.id);
    assert.equal(mapping?.accountId, accountId);
    assert.equal(mapping?.tools, false);
    await assert.rejects(
      importGitProject(deps, { account: 'pat', repo: 'octo/gone', name: 'x' }),
      /does not reach octo\/gone/
    );
  };

  it('lists, caches, searches and imports a token account’s repositories', async () => {
    let listed = 0;
    const host = createFakeHost({
      [`GET ${API}/user/repos`]: () => {
        listed += 1;

        return {
          body: [
            {
              full_name: 'octo/site',
              default_branch: 'main',
              clone_url: 'https://github.com/octo/site.git',
              description: 'The web site',
              permissions: { push: true },
              pushed_at: '2026-12-17T10:00:00Z',
            },
            {
              full_name: 'octo/api',
              default_branch: 'trunk',
              pushed_at: '2026-12-01T10:00:00Z',
            },
          ],
        };
      },
      [`GET ${API}/repos/octo/site/branches`]: {
        body: [{ name: 'main' }, { name: 'next' }],
      },
    });
    const deps = depsWith(host);
    await t.services.git.createAccount({
      label: 'pat',
      host: 'github.com',
      hostType: 'github',
      method: 'token',
      secret: 'github_pat_x',
    });

    const sources = /** @type {any[]} */ (await gitSources(deps));
    assert.equal(sources[0].lists, true);
    assert.equal(sources[0].jobTools.cli, null, 'a token gives jobs nothing');
    assert.doesNotMatch(JSON.stringify(sources), /github_pat_x|secretRef/);

    await verifyListings(deps, host, () => listed);
    await verifyProjects(deps, sources[0].id);
  });

  it('rejects a malformed GitHub App installation listing', async () => {
    const host = createFakeHost({
      [`GET ${API}/app/installations`]: { body: [{ id: 'invalid' }] },
    });
    await t.services.git.createAccount({
      label: 'app',
      host: 'github.com',
      hostType: 'github',
      method: 'github-app',
      appId: '42',
      secret: APP_KEY,
    });
    await assert.rejects(
      accountRepos(depsWith(host), 'app'),
      /invalid installation listing/
    );
  });

  it('lists every installation of a GitHub App and revokes its listing tokens', async () => {
    const host = createFakeHost({
      [`GET ${API}/app/installations`]: { body: [{ id: 1 }, { id: 2 }] },
      [`POST ${API}/app/installations/1/access_tokens`]: {
        status: 201,
        body: { token: 'ghs_one' },
      },
      [`POST ${API}/app/installations/2/access_tokens`]: {
        status: 201,
        body: { token: 'ghs_two' },
      },
      [`GET ${API}/installation/repositories`]: call => ({
        body: {
          repositories: [
            {
              full_name:
                call.headers.authorization === 'Bearer ghs_one'
                  ? 'org/one'
                  : 'org/two',
            },
          ],
        },
      }),
      [`DELETE ${API}/installation/token`]: { status: 204 },
    });
    await t.services.git.createAccount({
      label: 'app',
      host: 'github.com',
      hostType: 'github',
      method: 'github-app',
      appId: '42',
      secret: APP_KEY,
    });
    const listing = await accountRepos(depsWith(host), 'app');
    assert.deepEqual(
      listing.repos.map(repo => repo.path),
      ['org/one', 'org/two']
    );
    const minted = host.calls.filter(call =>
      call.url.endsWith('/access_tokens')
    );
    assert.deepEqual(minted[0]?.body, { permissions: { metadata: 'read' } });
    const revoked = host.calls.filter(call => call.method === 'DELETE');
    assert.equal(revoked.length, 2);

    const project = await importGitProject(depsWith(host), {
      account: 'app',
      repo: 'org/one',
      name: 'one',
      tools: true,
    });
    const mapping = await t.services.git.getMapping(project.id);
    assert.equal(mapping?.tools, true, 'an App gives jobs gh');
    await assert.rejects(
      importGitProject(depsWith(host), {
        account: 'app',
        repo: 'https://gitlab.com/org/other.git',
        name: 'other',
        tools: true,
      }),
      /app is an account on github\.com, and the repository is on gitlab\.com/
    );
    const other = await t.services.projects.list();
    assert.ok(!other.some(item => item.name === 'other'), 'nothing created');
  });

  it('asks for a URL from accounts without a listing', async () => {
    const host = createFakeHost({});
    await t.services.git.createAccount({
      label: 'forge',
      host: 'git.example',
      hostType: 'generic',
      method: 'token',
      secret: 'pw',
    });
    await assert.rejects(
      accountRepos(depsWith(host), 'forge'),
      /type the repository's URL/
    );
    await assert.rejects(
      repoBranches(depsWith(host), 'forge', 'https://elsewhere.example/r.git'),
      /not on git\.example/
    );
    for (const login of [
      'user:one two three',
      'user:one\u00a0two\tthree',
      'user@example.org:dummy @secret',
      'user:one\ntwo',
    ]) {
      await assert.rejects(
        repoBranches(depsWith(host), 'forge', `https://${login}@host:bad/x`),
        { message: 'unsafe repository URL' }
      );
    }
    const project = await importGitProject(depsWith(host), {
      account: 'forge',
      repo: 'https://git.example/team/r.git',
      name: 'r',
      pushBranches: false,
    });
    assert.equal(project.source, 'https://git.example/team/r.git');
  });

  it('reads branches with git ls-remote and the account credential', async () => {
    const fakeGit = join(t.paths.home, 'fake-git');
    await writeFile(
      fakeGit,
      `#!${process.execPath}\n` +
        "const args = process.argv.slice(2).join(' ');\n" +
        "if (!args.startsWith('ls-remote --symref -- https://git.example/team/r.git')) process.exit(2);\n" +
        // The tests run in Vespiary's own repository, whose settings are not the account's.
        "if (require('node:child_process').spawnSync('git', ['config', '--local', '--list']).status === 0) process.exit(3);\n" +
        "process.stdout.write('ref: refs/heads/dev\\tHEAD\\n' + 'a'.repeat(40) + '\\trefs/heads/dev\\n');\n",
      { mode: 0o755 }
    );
    await t.services.git.createAccount({
      label: 'forge',
      host: 'git.example',
      hostType: 'generic',
      method: 'token',
      secret: 'pw',
    });
    const branches = await repoBranches(
      {
        services: t.services,
        host: { fetch: createFakeHost({}).fetch, now: () => 0, git: fakeGit },
        home: t.paths.home,
      },
      'forge',
      'https://git.example/team/r.git'
    );
    assert.deepEqual(branches, { branches: ['dev'], defaultBranch: 'dev' });

    await writeFile(
      fakeGit,
      "#!/bin/sh\necho 'x: Permission denied (publickey).' >&2\necho 'fatal: Could not read from remote repository.' >&2\nexit 128\n"
    );
    await assert.rejects(
      repoBranches(
        {
          services: t.services,
          host: {
            fetch: createFakeHost({}).fetch,
            now: () => 0,
            git: fakeGit,
          },
          home: t.paths.home,
        },
        'forge',
        'https://git.example/team/r.git'
      ),
      /with forge: fatal: Could not read.*permission denied \(publickey\)\.$/
    );
  });
});

describe('the repository listing query', () => {
  it('takes a limit up to the listing cap, and an order', () => {
    assert.deepEqual(reposQuery.parse({ limit: '100' }), {
      search: '',
      refresh: false,
      limit: 100,
      sort: 'path',
    });
    assert.equal(reposQuery.parse({ sort: 'recent' }).sort, 'recent');
    assert.equal(reposQuery.safeParse({ sort: 'stars' }).success, false);
    assert.equal(reposQuery.safeParse({ limit: '0' }).success, false);
    assert.equal(reposQuery.safeParse({ limit: '2001' }).success, false);
  });
});
