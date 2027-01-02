import assert from 'node:assert/strict';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createLogger } from '#core/logger.mjs';
import { backfill } from '#store/migrations/071_issue_endpoints.mjs';
import { appKey } from '#test/app-key.mjs';
import { createTestServices } from '#test/services.mjs';

import { bindProvider } from '../issues/forge-items.mjs';
import { listOpen } from '../issues/forge-list.mjs';
import { forgeUpdate } from '../issues/forge-update.mjs';
import { forgeProviders } from '../issues/forge.mjs';
import { taskLink } from '../issues/task-links.mjs';
import { appliesTo } from '../issues/writes.mjs';

it('revalidates with ETag using a server-side grant and drops stale data on denial', async () => {
  await using fixture = await createTestServices();
  const { services, clock, paths } = fixture;
  const secret = 'github_pat_issue_secret';
  const opaque = 'OpaqueSecondCredential38!';
  await services.secrets.create({ label: 'Other integration', value: opaque });
  await services.git.createAccount({
    label: 'GitHub token',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    isDefault: true,
    secret,
  });
  const project = await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://github.com/acme/demo.git',
  });
  /** @type {Array<string|null>} */
  const seen = [];
  let denied = false;
  let limited = false;
  const factory = forgeProviders(
    { services, paths, clock, log: createLogger({ level: 'silent' }) },
    async (url, options) => {
      assert.equal(
        String(url),
        'https://api.github.com/repos/acme/demo/issues/12'
      );
      assert.equal(options?.redirect, 'error');
      const headers = new Headers(options?.headers);
      assert.equal(headers.get('authorization'), `Bearer ${secret}`);
      seen.push(headers.get('if-none-match'));
      if (limited) {
        return Response.json(
          { message: 'API rate limit exceeded for user ID 1.' },
          { status: 403 }
        );
      }
      if (denied) {
        return new Response(null, { status: 403 });
      }
      if (headers.get('if-none-match')) {
        return new Response(null, { status: 304 });
      }
      return Response.json(
        {
          title: 'Linked issue',
          state: 'open',
          body: `opaque ${secret} ${opaque}`,
        },
        { headers: { etag: '"issue-v1"' } }
      );
    }
  );

  const adapter = await factory(project);
  assert.ok(adapter);
  const initial = await adapter.read('issue', '12');
  const refreshed = await adapter.read('issue', '12');
  assert.equal(refreshed?.title, initial?.title);
  assert.doesNotMatch(JSON.stringify(initial), /github_pat_issue_secret/);
  assert.doesNotMatch(JSON.stringify(initial), /OpaqueSecondCredential38/);
  assert.doesNotMatch(JSON.stringify(refreshed), /OpaqueSecondCredential38/);
  denied = true;
  const blocked = await adapter.read('issue', '12');
  assert.equal(blocked, null);
  assert.deepEqual(seen, [null, '"issue-v1"', '"issue-v1"']);
  // GitHub says 403 to too many requests as well, which denies nothing.
  limited = true;
  await assert.rejects(adapter.read('issue', '12'), /rate limit exceeded/);
});

it("hands the caller a GitHub App's failed read once its token is revoked", async () => {
  await using fixture = await createTestServices();
  const { services, clock, paths } = fixture;
  await services.git.createAccount({
    label: 'GitHub App',
    host: 'github.com',
    hostType: 'github',
    method: 'github-app',
    appId: '123',
    isDefault: true,
    secret: appKey(),
  });
  const project = await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://github.com/acme/demo.git',
  });
  let revoked = false;
  const factory = forgeProviders(
    { services, paths, clock, log: createLogger({ level: 'silent' }) },
    async (url, options) => {
      const { pathname } = new URL(String(url));

      if (pathname === '/repos/acme/demo/installation') {
        return Response.json({ id: 7 });
      }

      if (pathname === '/app/installations/7/access_tokens') {
        return Response.json({ token: 'ghs_installationToken' });
      }

      if (options?.method === 'DELETE') {
        await delay(20);
        revoked = true;

        return new Response(null, { status: 204 });
      }

      return Response.json({ message: 'Gone' }, { status: 410 });
    }
  );
  const adapter = await factory(project);
  assert.ok(adapter);
  await assert.rejects(adapter.read('issue', '12'), /HTTP 410: Gone/);
  assert.equal(revoked, true);
});

it('excludes private and system GitLab notes in both response shapes', async () => {
  const adapter = bindProvider(
    {
      projectId: 'project',
      connectionId: 'gitlab',
      host: 'gitlab',
      domain: 'gitlab.com',
      path: 'acme/demo',
    },
    async path =>
      path.includes('/notes?')
        ? [
            { body: 'Legacy private', confidential: true },
            { body: 'Current private', internal: true },
            { body: 'System note', system: true },
            { body: 'Public note' },
          ]
        : { title: 'Public issue' },
    () => 0
  );
  const item = await adapter.read('issue', '12', true);
  assert.deepEqual(item?.comments, ['Public note']);
});

it('finds Gitea labels past the first page', async () => {
  const pages = [
    Array.from({ length: 50 }, (_, id) => ({ id, name: `label-${id}` })),
    [{ id: 50, name: 'late' }],
    [],
  ];
  /** @type {unknown[]} */
  const sent = [];
  /**
   * @param {string[]} labels - Names to set
   * @returns {Promise<void>}
   */
  const update = labels =>
    forgeUpdate(
      async (path, options) => {
        if (options?.method === 'PUT') {
          sent.push(options.body);
          return;
        }
        const page = new URL(path, 'http://host').searchParams.get('page');
        return pages[Number(page) - 1];
      },
      {
        projectId: 'project',
        connectionId: 'tea',
        host: 'gitea',
        domain: 'gitea.example',
        path: 'acme/demo',
      },
      '12',
      { labels }
    );
  await update(['late', 'label-3']);
  assert.deepEqual(sent, [{ labels: [50, 3] }]);
  await assert.rejects(update(['gone']), /label was not found/);
});

it('uses installation-relative GitLab endpoints and full web links', async () => {
  await using fixture = await createTestServices();
  const { services, clock, paths } = fixture;
  const apiUrl = 'https://git.example.org/git/api/v4';
  await services.git.createAccount({
    label: 'lab',
    host: 'git.example.org',
    hostType: 'gitlab',
    apiUrl,
    method: 'token',
    secret: 'private',
    isDefault: true,
  });
  const project = await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://git.example.org/git/group/demo.git',
  });
  /** @type {string[]} */
  const calls = [];
  const factory = forgeProviders(
    { services, clock, paths, log: createLogger({ level: 'silent' }) },
    async url => {
      calls.push(String(url).split('?')[0]);
      return Response.json({
        title: 'Found',
        web_url: 'https://wrong.example/other',
      });
    }
  );
  const adapter = await factory(project);
  assert.ok(adapter);
  assert.equal(adapter.repo.path, 'group/demo');
  const item = await adapter.read('issue', '12');
  assert.equal(item?.url, 'https://git.example.org/git/group/demo/-/issues/12');
  assert.ok(item);
  assert.deepEqual(taskLink(adapter.repo, project.name, item), {
    label: 'GitLab',
    mark: 'gitlab',
    project: 'demo',
    key: '12',
    url: item.url,
  });
  assert.equal(
    taskLink(adapter.repo, project.name, {
      ...item,
      url: 'https://wrong.example/other',
    }),
    null
  );
  await adapter.search('Found', 'issue');
  await adapter.comment('12', 'Done');
  const base = `${apiUrl}/projects/group%2Fdemo/issues`;
  assert.deepEqual(calls, [
    `${base}/12`,
    base,
    `${base}/12`,
    `${base}/12/notes`,
  ]);
});

it('refuses an adapter made before its account moved, instead of sending the new token to the old API', async () => {
  await using fixture = await createTestServices();
  const { services, clock, paths } = fixture;
  const account = await services.git.createAccount({
    label: 'lab',
    host: 'git.example.org',
    hostType: 'gitlab',
    method: 'token',
    isDefault: true,
    secret: 'glpat-old',
  });
  const project = await services.projects.create({
    name: 'moving',
    sourceKind: 'git',
    source: 'https://git.example.org/group/demo.git',
  });
  /** @type {string[]} */
  const sent = [];
  const factory = forgeProviders(
    { services, paths, clock, log: createLogger({ level: 'silent' }) },
    async (url, options) => {
      const headers = new Headers(options?.headers);
      sent.push(`${new URL(url).host} ${headers.get('authorization')}`);
      return Response.json({ title: 'Found' });
    }
  );
  const adapter = await factory(project);
  assert.ok(adapter);
  await adapter.read('issue', '1');
  await services.git.updateAccount(account.id, {
    apiUrl: 'https://new.example.org/api/v4',
    secret: 'glpat-new',
  });
  const outcome = await adapter.read('issue', '2').catch(error => error);
  assert.deepEqual(sent, ['git.example.org Bearer glpat-old']);
  assert.equal(outcome.code, 'E_CONFLICT');

  const current = await factory(project);
  await current?.read('issue', '2');
  assert.equal(sent.at(-1), 'new.example.org Bearer glpat-new');
});

it('drops saved links when only the API endpoint of a connection changes', async () => {
  await using fixture = await createTestServices();
  const { services, clock, paths } = fixture;
  const account = await services.git.createAccount({
    label: 'GitLab token',
    host: 'git.example.org',
    hostType: 'gitlab',
    method: 'token',
    isDefault: true,
    secret: 'glpat-endpoint-secret',
  });
  const project = await services.projects.create({
    name: 'endpoint',
    sourceKind: 'git',
    source: 'https://git.example.org/group/demo.git',
  });
  const factory = forgeProviders({
    services,
    paths,
    clock,
    log: createLogger({ level: 'silent' }),
  });
  const before = await factory(project);
  assert.ok(before);
  const saved = {
    ...before.repo,
    kind: /** @type {const} */ ('issue'),
    key: '12',
    url: 'https://git.example.org/group/demo/-/issues/12',
    title: '',
    state: null,
    refreshedAt: 0,
  };
  assert.equal(appliesTo(before.repo, saved), true);
  await services.git.updateAccount(account.id, {
    apiUrl: 'https://other.example.org/api/v4',
    secret: 'glpat-replacement-secret',
  });
  const after = await factory(project);
  assert.ok(after);
  assert.equal(appliesTo(after.repo, saved), false);
});

it('binds only verifiable legacy links across GitLab endpoint changes', async () => {
  for (const change of [
    'unchanged',
    'before upgrade',
    'after upgrade',
    'default',
  ]) {
    await using fixture = await createTestServices();
    const { services, clock, paths, store } = fixture;
    const account = await services.git.createAccount({
      label: 'legacy',
      host: 'git.example.org',
      hostType: 'gitlab',
      method: 'token',
      secret: 'token',
      isDefault: true,
      apiUrl: change === 'default' ? null : 'https://other.example.org/api/v4',
    });
    const project = await services.projects.create({
      name: 'legacy',
      sourceKind: 'git',
      source: 'https://git.example.org/group/demo.git',
    });
    const job = await services.queue.enqueue(
      { project: project.id, title: 'legacy', prompt: 'test' },
      { by: 'test' }
    );
    const factory = forgeProviders({
      services,
      paths,
      clock,
      log: createLogger({ level: 'silent' }),
    });
    const before = await factory(project);
    assert.ok(before?.repo.endpoint);
    clock.advance(10);
    const legacy = {
      ...before.repo,
      endpoint: undefined,
      kind: /** @type {const} */ ('issue'),
      key: '12',
      url: 'https://git.example.org/group/demo/-/issues/12',
      title: '',
      state: null,
      refreshedAt: clock.now(),
    };
    await store.run('UPDATE jobs SET issue_links = ? WHERE id = ?', [
      JSON.stringify({ issues: [legacy] }),
      job.id,
    ]);
    clock.advance(10);
    const reset = { apiUrl: null, secret: '[REDACTED_SECRET]' };
    if (change === 'before upgrade') {
      await services.git.updateAccount(account.id, reset);
    }
    await backfill(store);
    const upgraded = await services.jobs.get(job.id);
    const saved = upgraded.links?.issues[0];
    assert.ok(saved);
    assert.equal(
      saved.endpoint,
      change === 'before upgrade' ? undefined : before.repo.endpoint
    );
    if (change === 'after upgrade') {
      await services.git.updateAccount(account.id, reset);
    }
    const current = await factory(project);
    assert.ok(current);
    assert.equal(
      appliesTo(current.repo, saved),
      change === 'unchanged' || change === 'default',
      change
    );
  }
});

it('lists open issues a page at a time, without pull requests', async () => {
  const rows = [
    {
      number: 4,
      iid: 4,
      state: 'open',
      title: 'Four',
      html_url: 'https://wrong.example/other',
    },
    { number: 5, state: 'open', title: 'A pull', pull_request: {} },
    { number: 6, state: 'open', title: 'Hidden', confidential: true },
    { number: 7, state: 'closed', title: 'Gone' },
  ];
  const full = Array.from({ length: 20 }, () => rows[0]);
  /** @type {[string, unknown, string[], boolean][]} */
  const seen = [];

  for (const [host, body] of /** @type {const} */ ([
    ['github', { items: rows, total_count: 41 }],
    ['gitlab', full],
    ['gitea', rows],
  ])) {
    /** @type {string[]} */
    const asked = [];
    const adapter = {
      repo: {
        projectId: 'p',
        connectionId: 'c',
        host,
        domain: 'git.example',
        path: 'acme/demo',
      },
      /**
       * @param {string} path - The endpoint
       * @returns {Promise<unknown>} The host's answer
       */
      request: async path => {
        asked.push(path);
        return body;
      },
      now: () => 0,
    };
    const page = await listOpen(adapter, { q: 'dark "mode"', page: 2 });
    const link = taskLink(adapter.repo, 'demo', page.issues[0]);
    assert.deepEqual(link, {
      key: '4',
      project: 'demo',
      mark: host,
      label: { github: 'GitHub', gitlab: 'GitLab', gitea: 'Gitea' }[host],
      url: `https://git.example/acme/demo/${host === 'gitlab' ? '-/' : ''}issues/4`,
    });
    for (const key of ['0', '1.2', '-1', '4?next=5', '4/../6']) {
      assert.equal(
        taskLink(adapter.repo, 'demo', {
          key,
          url: `https://git.example/acme/demo/issues/${key}`,
        }),
        null
      );
    }
    seen.push([
      host,
      asked[0],
      page.issues.slice(0, 2).map(issue => issue.key),
      page.more,
    ]);
  }

  assert.deepEqual(seen, [
    [
      'github',
      '/../search/issues?q=repo%3Aacme%2Fdemo+is%3Aissue+is%3Aopen+%22dark++mode%22&sort=updated&order=desc&page=2&per_page=20',
      ['4'],
      true,
    ],
    [
      'gitlab',
      '/issues?state=opened&order_by=updated_at&sort=desc&search=dark+%22mode%22&page=2&per_page=20',
      ['4', '4'],
      true,
    ],
    [
      'gitea',
      '/issues?state=open&type=issues&q=dark+%22mode%22&limit=20&page=2&per_page=20',
      ['4'],
      false,
    ],
  ]);
});

it('says so when the host lists nothing for the account', async () => {
  const adapter = {
    repo: {
      projectId: 'p',
      connectionId: 'c',
      host: /** @type {const} */ ('gitea'),
      domain: 'git.example',
      path: 'acme/demo',
    },
    request: async () => null,
    now: () => 0,
  };

  await assert.rejects(
    listOpen(adapter, { q: '', page: 1 }),
    /did not list the issues/
  );
});

it('lists a page of issues whose texts are long', async () => {
  await using fixture = await createTestServices();
  const { services, clock, paths } = fixture;
  await services.git.createAccount({
    label: 'GitHub token',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    isDefault: true,
    secret: 'github_pat_list_secret',
  });
  const project = await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://github.com/acme/demo.git',
  });
  const items = Array.from({ length: 20 }, (_, index) => ({
    number: index + 1,
    title: `Crash ${index + 1}`,
    state: 'open',
    body: 'log line\n'.repeat(5000),
  }));
  const factory = forgeProviders(
    { services, paths, clock, log: createLogger({ level: 'silent' }) },
    async () => Response.json({ total_count: 20, items })
  );

  const adapter = await factory(project);
  const page = await adapter?.listOpen({ q: '', page: 1 });

  assert.equal(page?.issues.length, 20);
});
