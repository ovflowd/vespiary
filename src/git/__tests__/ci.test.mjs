/** @import { Project as ProjectType, Account } from '#services/types.d.ts' */
/** @import { Snapshot } from '../ci/types.d.ts' */
/** @import { HostDeps } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { cli } from '#cli/__tests__/fixtures/cli.mjs';
import { createClient } from '#cli/client.mjs';
import { exportSeed } from '#cli/settings-export.mjs';
import { applySeed } from '#config/seed.mjs';
import { jobWithCi, settingsFor, withCi } from '#services/ci.mjs';
import { validSettings } from '#services/merge-policy.mjs';
import { notifications } from '#services/notifications.mjs';
import { openStore } from '#store/index.mjs';
import { migrate } from '#store/migrate.mjs';
import { MIGRATIONS } from '#store/migrations/index.mjs';
import { appKey } from '#test/app-key.mjs';
import { expectJson, startTestDaemon } from '#test/daemon.mjs';
import { createTestServices } from '#test/services.mjs';

import { connect, excerpt } from '../ci/client.mjs';
import { poll } from '../ci/observer.mjs';
import { stepReaders } from '../ci/step-reads.mjs';
import { hostDeps } from '../host-deps.mjs';
import { createGitModule } from '../index.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import {Services} from '#services/types.d.ts' */
/** @import {FetchLike} from '../types.d.ts' */

const a = 'a'.repeat(40);
const b = 'b'.repeat(40);
const secret = 'test-account-credential';
const log = [
  '2026-01-01T10:00:00Z before',
  '2026-01-01T10:00:02Z test failed ghp_aFakeGitHubToken',
  `2026-01-01T10:00:03Z ${secret}`,
  '2026-01-01T10:00:04Z API_KEY=hidden',
  '2026-01-01T10:00:10Z after',
].join('\n');
const step = {
  name: 'Unit tests',
  conclusion: 'failure',
  started_at: '2026-01-01T10:00:01Z',
  completed_at: '2026-01-01T10:00:05Z',
};

/** @param {Services} services - Fixture
 * @param {string} [appSecret] - Use a GitHub App instead of a stored token
 * @returns {Promise<ProjectType>}
 */
async function setup(services, appSecret) {
  await services.git.createAccount({
    label: 'ci',
    host: 'github.com',
    hostType: 'github',
    ...(appSecret
      ? { method: 'github-app', appId: '123', secret: appSecret }
      : { method: 'token', secret }),
    isDefault: true,
  });
  return services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://github.com/acme/demo.git',
    defaultBranch: 'main',
  });
}

/**
 * An API with a movable head and independently controlled response codes.
 * @returns {{ fetch: FetchLike; state: { sha: string; status: string; conclusion: string; empty: boolean; code: number; calls: number; runs: number; conditional: number; }; }}
 */
function fake() {
  const state = {
    sha: a,
    status: 'queued',
    conclusion: '',
    empty: false,
    code: 200,
    calls: 0,
    runs: 0,
    conditional: 0,
  };
  /** @type {FetchLike} */
  const fetch = async (url, init) => {
    if (url === 'https://logs.blob.core.windows.net/test') {
      assert.equal(init?.headers?.authorization, undefined);
      return new Response(log);
    }
    assert.equal(init?.headers?.authorization, `Bearer ${secret}`);
    assert.equal(init?.redirect, 'manual');
    state.calls++;
    const { sha, status, conclusion, code } = state;
    const response = other(url, { code, sha, conclusion });
    if (response) {
      return response;
    }
    assert.ok(url.includes(`head_sha=${sha}`));
    state.runs++;
    const etag = JSON.stringify([status, conclusion, state.empty]);
    if (init?.headers?.['if-none-match'] === etag) {
      state.conditional++;
      return new Response(null, { status: 304 });
    }
    const run = {
      name: 'Build',
      id: sha === a ? 1 : 2,
      status,
      conclusion,
      head_sha: sha,
      html_url: 'javascript:bad()',
    };
    return Response.json(
      { workflow_runs: state.empty ? [] : [run] },
      { headers: { etag } }
    );
  };
  return { fetch, state };
}

/** @param {Services} s - Services
 * @param {string[]|null} [projectIds] - Visibility
 * @returns {Promise<{ actionable: boolean; read: boolean; occurrences: number; summary: string | undefined; history: { key: string; title: string; detail: string; path: string; at: number; }[] | undefined; key: string; kind: string; ci?: { project: string; name: string; sha?: string; url?: string; }; title: string; detail: string; at: number; path: string; severity: string; ref?: string; change?: string[]; digest?: string; account?: Pick<Account, 'authKind' | 'provider' | 'lastErrorClass' | 'cooldownUntil'>; activity?: string; state?: string; initiallyRead?: boolean; projectId?: string; projectName?: string; personId?: string; personName?: string; requestedBy?: string; requesterPersonId?: string; review?: { id: string; kind: string; name: string; version: string; }; update?: { node: { id: string; name: string; }; item: { id: string; label: string; latest: string | null; }; }; }[]>}
 */
async function inbox(s, projectIds = null) {
  const page = await notifications(
    s,
    { admin: false, owner: 'member', projectIds },
    0,
    { cursor: 0, limit: 100 }
  );
  return page.items.filter(row => row.kind === 'ci');
}

/** @param {Services} services - Services
 * @param {string} id - Project
 * @returns {Promise<Snapshot | undefined>}
 */
async function main(services, id) {
  const mains = await services.ci.mains();
  return mains.get(id);
}

it('observes a pushed job by SHA, backs off on 304 and stops on success', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const p = await setup(s);
  const { fetch, state } = fake();
  const ctx = { services: s, host: hostDeps(t, { fetch }) };
  const job = await s.queue.enqueue(
    { project: p.id, title: 'Build', prompt: 'Build' },
    { by: 'test' }
  );
  const lease = await s.queue.lease({ nodeId: 'n1' });
  assert.ok(lease);
  const done = await s.queue.complete(job.id, lease.leaseToken, {
    metadata: { pushed: true, commit: a },
  });
  const owner = await jobWithCi(s, done, true);
  const member = await jobWithCi(s, done, false);
  assert.ok('ciRefresh' in owner && owner.ciRefresh);
  assert.ok(!('ciRefresh' in member));
  await poll(ctx);
  const [queued] = await s.ci.decorate([done]);
  assert.equal(queued.ci?.state, 'queued');
  clock.advance(14999);
  await poll(ctx);
  assert.equal(state.runs, 1);
  clock.advance(1);
  state.status = 'in_progress';
  await poll(ctx);
  const [running] = await s.ci.decorate([done]);
  assert.equal(running.ci?.state, 'running');
  clock.advance(60000);
  await poll(ctx);
  assert.equal(state.conditional, 1);
  clock.advance(300000);
  state.status = 'completed';
  state.conclusion = 'success';
  await poll(ctx);
  const [passed] = await s.ci.decorate([done]);
  assert.equal(passed.ci?.state, 'passing');
  clock.advance(7200000);
  await poll(ctx);
  assert.equal(state.runs, 4);
  const notices = await inbox(s);
  assert.deepEqual(notices, []);
});

it('keeps no answer about one run, which pushes out none that is asked again', async () => {
  await using t = await createTestServices();
  const s = t.services;
  const p = await setup(s);
  /** @type {string[]} */
  const conditional = [];
  /** @type {FetchLike} */
  const fetch = async (url, init) => {
    if (init?.headers?.['if-none-match']) {
      conditional.push(url);
      return new Response(null, { status: 304 });
    }
    const body = url.includes('/jobs?') ? { jobs: [] } : { name: 'Build' };
    return Response.json(body, { headers: { etag: '"one"' } });
  };
  const ctx = { services: s, host: hostDeps(t, { fetch }) };
  const client = await connect(ctx, p);
  const host = /** @type {any} */ ({ client, recent: async () => [] });
  const readers = stepReaders(host);
  const run = /** @type {Parameters<typeof readers.jobs>[0]} */ ({
    id: 7,
    workflowId: 3,
  });

  await readers.workflow(run);
  for (let id = 100; id < 300; id++) {
    await readers.jobs({ ...run, id });
  }
  await readers.workflow(run);

  assert.deepEqual(
    conditional.map(url => url.split('/actions/')[1]),
    ['workflows/3']
  );
});

it('shows a published job even when its stored CI result is corrupt', async () => {
  await using t = await createTestServices();
  const s = t.services;
  const p = await setup(s);
  const { id } = await s.queue.enqueue(
    { project: p.id, title: 'Build', prompt: 'Build' },
    { by: 'test' }
  );
  const lease = await s.queue.lease({ nodeId: 'n1' });
  assert.ok(lease);
  const done = await s.queue.complete(id, lease.leaseToken, {
    metadata: { pushed: true, commit: a },
  });
  await t.store.run(
    'INSERT INTO ci_results (project_id,sha,source,result) VALUES (?,?,?,?)',
    [p.id, a, p.source, '{']
  );
  const [shown] = await s.ci.decorate([done]);
  assert.equal(shown.id, id);
  assert.equal(shown.ci, undefined);
});

it('tracks a force push, keeps one scoped notice until recovery and records failed steps', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const p = await setup(s);
  const { fetch, state } = fake();
  const ctx = { services: s, host: hostDeps(t, { fetch }) };
  await poll(ctx, true);
  clock.advance(15000);
  Object.assign(state, { sha: b, status: 'completed', conclusion: 'failure' });
  await poll(ctx);
  const snapshot = await main(s, p.id);
  assert.equal(snapshot?.current?.sha, b);
  assert.equal(snapshot?.current?.runs[0].failures[0].steps[0].name, step.name);
  const hidden = await inbox(s, []);
  assert.deepEqual(hidden, []);
  const notices = await inbox(s, [p.id]);
  assert.equal(notices.length, 1);
  assert.match(notices[0].title, /CI red on main since b+: Build \/ Linux/);
  assert.equal(
    notices[0].ci?.url,
    'https://github.com/acme/demo/actions/runs/2'
  );
  await s.ci.schedule(p.id);
  await poll(ctx);
  const again = await inbox(s);
  assert.deepEqual(again, notices);
  clock.advance(300000);
  await poll(ctx);
  assert.equal(state.runs, 3);
  state.sha = a;
  state.conclusion = 'success';
  clock.advance(300000);
  await poll(ctx);
  const recovered = await inbox(s);
  assert.deepEqual(recovered, []);
  const green = await main(s, p.id);
  assert.equal(green?.green, a);
  assert.equal(green?.history?.length, 2);
});

it('keeps a dismissed CI incident hidden when the next commit also fails', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const p = await setup(s);
  const { fetch, state } = fake();
  const ctx = { services: s, host: hostDeps(t, { fetch }) };
  Object.assign(state, { status: 'completed', conclusion: 'failure' });
  await poll(ctx, true);
  const [notice] = await inbox(s);
  const scope = { admin: false, owner: 'member', projectIds: [p.id] };
  await notifications(s, scope, clock.now(), {
    cursor: 0,
    limit: 100,
    change: { action: 'dismiss', key: notice.key },
  });
  const dismissed = await inbox(s);
  assert.deepEqual(dismissed, []);
  state.sha = b;
  clock.advance(300000);
  await poll(ctx);
  const current = await main(s, p.id);
  assert.equal(current?.red?.sha, b);
  const refreshed = await inbox(s);
  assert.deepEqual(refreshed, []);
});

const APP_KEY = appKey();

/** Issue installation tokens for the same movable repository.
 * @param {TestServices} t - Fixture
 * @returns {{ ctx: { services: Services; host: HostDeps; }; state: { sha: string; status: string; conclusion: string; empty: boolean; code: number; calls: number; runs: number; conditional: number; } & { installation: number; lookups: number; }; }}
 */
function appHost(t) {
  const repo = fake();
  const state = Object.assign(repo.state, {
    installation: 200,
    lookups: 0,
  });
  /** @type {FetchLike} */
  const fetch = async (url, init) => {
    if (url.endsWith('/installation')) {
      state.lookups++;
      return Response.json(
        { id: 7 },
        {
          status: state.installation,
          headers: state.installation === 429 ? { 'retry-after': '90' } : {},
        }
      );
    }
    if (url.endsWith('/app/installations/7/access_tokens')) {
      return Response.json({ token: secret }, { status: 201 });
    }
    return repo.fetch(url, init);
  };
  return { ctx: { services: t.services, host: hostDeps(t, { fetch }) }, state };
}

for (const status of [403, 503, 429]) {
  it(`resumes branch observation after GitHub App installation HTTP ${status}`, async () => {
    await using t = await createTestServices();
    const { services, clock } = t;
    const p = await setup(services, APP_KEY);
    const { ctx, state } = appHost(t);
    Object.assign(state, { status: 'completed', conclusion: 'success' });
    await poll(ctx, true);
    const initial = await main(services, p.id);
    assert.equal(initial?.green, a);

    state.installation = status;
    clock.advance(300000);
    await poll(ctx);
    const interrupted = await main(services, p.id);
    assert.equal(state.lookups, 2);
    state.installation = 200;
    state.sha = b;
    clock.advance(7200000);
    await poll(ctx, true);
    const recovered = await main(services, p.id);
    assert.equal(recovered?.green, b);
    assert.equal(recovered?.problem, undefined);
    assert.match(
      interrupted?.problem ?? '',
      status === 429 ? /rate limited/ : /Could not read/
    );
  });
}

it('resumes observation after message-only secondary rate limits at each GitHub endpoint', async t => {
  for (const endpoint of [
    '/installation',
    '/access_tokens',
    '/branches/main',
    '/check-runs',
  ]) {
    await t.test(endpoint, async () => {
      await using fixture = await createTestServices();
      const { services, clock } = fixture;
      const p = await setup(services, APP_KEY);
      const { ctx, state } = appHost(fixture);
      const fetch = ctx.host.fetch;
      let limited = false;
      let refusals = 0;
      ctx.host.fetch = async (url, init) => {
        if (limited && new URL(url).pathname.endsWith(endpoint)) {
          refusals++;
          return Response.json(
            { message: 'You have exceeded a secondary rate limit.' },
            { status: 403 }
          );
        }
        return fetch(url, init);
      };
      Object.assign(state, { status: 'completed', conclusion: 'success' });
      await poll(ctx, true);
      const initial = await main(services, p.id);
      assert.equal(initial?.green, a);

      limited = true;
      state.sha = b;
      clock.advance(300000);
      await poll(ctx);
      assert.equal(refusals, 1);
      const interrupted = await main(services, p.id);
      assert.equal(interrupted?.green, a);
      clock.advance(59999);
      const lookups = state.lookups;
      await poll(ctx, true);
      assert.equal(refusals, 1);
      assert.equal(state.lookups, lookups);

      limited = false;
      clock.advance(1);
      await poll(ctx);
      const recovered = await main(services, p.id);
      assert.equal(recovered?.green, b);
      assert.equal(recovered?.problem, undefined);
      assert.match(interrupted?.problem ?? '', /rate limited/);
    });
  }
});

it('retries missing repository, branch and run resources', async t => {
  for (const resource of [
    '/demo',
    '/branches/main',
    '/actions/runs',
    '/check-runs',
    '/actions/runs/1/jobs',
  ]) {
    await t.test(resource, async () => {
      await using fixture = await createTestServices();
      const { services, clock } = fixture;
      const project = await setup(services);
      const { fetch, state } = fake();
      Object.assign(state, { status: 'completed', conclusion: 'failure' });
      let missing = true;
      let requests = 0;
      const host = hostDeps(fixture, {
        fetch: async (url, init) => {
          const { pathname, search } = new URL(url);
          // The records of red steps read the branch on their own.
          if (pathname.endsWith(resource) && !search.includes('branch=')) {
            requests++;
            if (missing) {
              return new Response(null, { status: 404 });
            }
          }
          if (new URL(url).pathname.endsWith('/demo')) {
            return Response.json({ default_branch: 'main' });
          }
          return fetch(url, init);
        },
      });
      const ctx = { services, host };
      if (resource === '/demo') {
        await services.projects.update(project.id, { defaultBranch: null });
      }

      await poll(ctx, true);
      assert.equal(requests, 1);
      missing = false;
      clock.advance(299999);
      await poll(ctx, true);
      assert.equal(requests, 1);
      clock.advance(1);
      await poll(ctx, true);
      assert.ok(requests >= 2);
      const recovered = await main(services, project.id);
      assert.equal(recovered?.current?.state, 'failing');
      assert.equal(recovered?.problem, undefined);
    });
  }
});

it('keeps pinned watches through outages before their first result', async t => {
  for (const code of [429, 503]) {
    await t.test(String(code), async () => {
      await using fixture = await createTestServices();
      const { services, clock } = fixture;
      const project = await setup(services);
      const { fetch, state } = fake();
      const ctx = { services, host: hostDeps(fixture, { fetch }) };
      await services.ci.schedule(project.id, a);
      state.code = code;
      await poll(ctx);
      // A rate limit stops every request. An outage may be of one endpoint.
      assert.equal(state.calls, code === 429 ? 1 : 2);
      clock.advance(7200000);
      state.code = 200;
      await poll(ctx);
      const queued = await services.ci.results([a]);
      assert.equal(queued.get(project.id + a)?.state, 'queued');
      clock.advance(15000);
      Object.assign(state, { status: 'completed', conclusion: 'success' });
      await poll(ctx);
      const completed = await services.ci.results([a]);
      assert.equal(completed.get(project.id + a)?.state, 'passing');
    });
  }
});

it('keeps projects editable after upgrading legacy CI overrides', async () => {
  await using t = await createTestServices({ migrate: false });
  const { store, services } = t;
  const { projects } = services;
  const beforeCi = MIGRATIONS.findIndex(m => m.id === '059_ci');
  await migrate(store, { migrations: MIGRATIONS.slice(0, beforeCi) });
  const overrides = [
    {},
    { ci: null },
    { ci: 'default' },
    { ci: { enabled: false } },
  ];
  for (const [i, override] of overrides.entries()) {
    const name = `legacy-${i}`;
    await store.run(
      `INSERT INTO projects (id, name, source_kind, source, provider_overrides, created_at)
       VALUES (?, ?, 'git', 'https://github.com/acme/demo.git', ?, 0)`,
      [name, name, JSON.stringify({ codex: 'project-model', ...override })]
    );
  }

  await migrate(store);
  const listed = await projects.list();
  assert.deepEqual(
    listed.map(p => p.name),
    overrides.map((_, i) => `legacy-${i}`)
  );
  const invalid = await projects.invalidSettings();
  assert.deepEqual(invalid, []);
  for (const [i, p] of listed.entries()) {
    assert.deepEqual(p.providerOverrides, { codex: 'project-model' });
    assert.equal(settingsFor(p)?.observe, true);
    const updated = await projects.update(p.id, { labels: ['upgraded'] });
    assert.deepEqual(updated.labels, ['upgraded']);
    const row = await store.get(
      'SELECT provider_overrides FROM projects WHERE id=?',
      [p.id]
    );
    assert.deepEqual(JSON.parse(row?.provider_overrides), {
      codex: 'project-model',
      ...overrides[i],
    });
    const repaired = await projects.update(p.id, {
      providerOverrides: { ...p.providerOverrides, ci: { observe: false } },
    });
    assert.equal(settingsFor(repaired)?.observe, false);
    assert.equal(repaired.providerOverrides.codex, 'project-model');
    await assert.rejects(
      projects.update(p.id, { providerOverrides: { ci: 'default' } }),
      /Invalid project policy/
    );
  }
});

it('preserves legacy CI through replacement saves and settings export', async t => {
  await using daemon = await startTestDaemon({ modules: [] });
  const { services } = daemon;
  await using resources = new AsyncDisposableStack();
  const store = openStore({
    driver: 'sqlite',
    url: daemon.daemon.config.store.url,
  });
  resources.defer(() => store.close());
  const client = createClient({ kind: 'socket', socket: daemon.socket });
  const legacy = { model: 'legacy-ci-model', enabled: false };
  for (const [name, changes] of Object.entries({
    labels: { labels: ['upgraded'] },
    'git-policy': { gitPolicy: { delivery: 'pull-request' } },
    'merge-queue': { mergeQueue: { enabled: true } },
  })) {
    await t.test(name, async () => {
      const project = await services.projects.create({
        name,
        sourceKind: 'git',
        source: 'https://github.com/acme/demo.git',
      });
      await store.run('UPDATE projects SET provider_overrides=? WHERE id=?', [
        JSON.stringify({ codex: 'project-model', ci: legacy }),
        project.id,
      ]);
      const path = `/projects/${project.id}`;
      const current = await client.get(path);
      assert.deepEqual(current.providerOverrides, { codex: 'project-model' });
      const updated = await client.patch(
        path,
        'labels' in changes
          ? { ...changes, providerOverrides: current.providerOverrides }
          : { providerOverrides: { ...current.providerOverrides, ...changes } }
      );
      assert.deepEqual(
        'labels' in changes ? updated.labels : updated.providerOverrides,
        'labels' in changes
          ? changes.labels
          : { codex: 'project-model', ...changes }
      );
      const row = await store.get(
        'SELECT provider_overrides FROM projects WHERE id=?',
        [project.id]
      );
      const decoded = JSON.parse(row?.provider_overrides);
      assert.ok(validSettings({ provider_overrides: decoded }));
      assert.deepEqual(decoded.ci, legacy);
      const exported = await exportSeed(client, {});
      assert.ok(Array.isArray(exported.projects));
      const saved = exported.projects.find(p => p.name === name);
      assert.deepEqual(saved?.providerOverrides, updated.providerOverrides);
      assert.deepEqual(saved?.legacyCi, legacy);

      const viewer = await services.tokens.create({
        label: name,
        role: 'observer',
      });
      const readClient = createClient({
        kind: 'http',
        url: daemon.url,
        token: viewer.token,
      });
      const readExport = await exportSeed(readClient, {});
      assert.ok(Array.isArray(readExport.projects));
      const shown = readExport.projects.find(p => p.name === name);
      assert.deepEqual(shown?.providerOverrides, updated.providerOverrides);
      assert.equal(shown?.legacyCi, undefined);

      await client.patch(path, { providerOverrides: { ci: null } });
      const cleared = await exportSeed(client, {});
      assert.ok(Array.isArray(cleared.projects));
      const clearedProject = cleared.projects.find(p => p.name === name);
      assert.deepEqual(clearedProject?.providerOverrides, {});
      assert.equal(clearedProject?.legacyCi, undefined);
    });
  }
});

it('rejects malformed current CI settings during seed restore', async t => {
  for (const [invalid, ci] of Object.entries({
    'workfows=[CI]': { workfows: ['CI'] },
    'observe=false, workflows=CI': { observe: false, workflows: 'CI' },
  })) {
    for (const mode of ['bootstrap', 'import', 'import --force']) {
      await t.test(`${mode}, ${invalid}`, async () => {
        await using daemon = await startTestDaemon({ modules: [] });
        const { services } = daemon;
        const { projects } = services;
        const project = {
          name: 'invalid-ci',
          sourceKind: /** @type {const} */ ('git'),
          source: 'https://github.com/acme/demo.git',
          providerOverrides: { ci },
        };
        const seed = {
          settings: {},
          projects: [project],
          people: [],
          accounts: [],
        };
        const force = mode === 'import --force';
        const providerOverrides = { ci: { workflows: ['CI'] } };
        if (force) {
          await projects.create({ ...project, providerOverrides });
        }

        if (mode === 'bootstrap') {
          await assert.rejects(applySeed({ services, seed }), {
            code: 'E_INVALID',
            message: /Invalid project policy/,
          });
        } else {
          const flags = force ? ['--force'] : [];
          const result = await cli(['config', 'import', '-', ...flags], {
            env: { VESPIARY_SOCKET: daemon.socket },
            stdin: JSON.stringify(seed),
          });
          assert.notEqual(result.code, 0);
          assert.match(result.stderr, /Invalid project policy/);
        }

        const saved = await projects.find(project.name);
        assert.deepEqual(
          saved?.providerOverrides,
          force ? providerOverrides : undefined
        );
      });
    }
  }
});

it('restores legacy CI without activating it', async t => {
  await using daemon = await startTestDaemon({ modules: [] });
  const { services } = daemon;
  const { projects } = services;
  await using resources = new AsyncDisposableStack();
  const store = openStore({
    driver: 'sqlite',
    url: daemon.daemon.config.store.url,
  });
  resources.defer(() => store.close());
  const client = createClient({ kind: 'socket', socket: daemon.socket });
  const env = { VESPIARY_SOCKET: daemon.socket };
  const input = {
    name: 'legacy',
    sourceKind: /** @type {const} */ ('git'),
    source: 'https://github.com/acme/demo.git',
  };
  const { id } = await projects.create(input);
  const legacy = { model: 'old-model', observe: false };
  const providerOverrides = { codex: 'project-model' };
  const oldOverrides = { ...providerOverrides, ci: legacy };
  await store.run('UPDATE projects SET provider_overrides=? WHERE id=?', [
    JSON.stringify(oldOverrides),
    id,
  ]);
  const exported = await cli(['config', 'export', '--json'], { env });
  assert.equal(exported.code, 0, exported.stderr);
  const seed = exported.json();
  assert.deepEqual(seed.projects[0].legacyCi, legacy);
  assert.deepEqual(seed.projects[0].providerOverrides, providerOverrides);
  await projects.remove(id);

  const oldEntry = { ...input, providerOverrides: oldOverrides };
  await assert.rejects(
    client.post('/projects', oldEntry),
    /Invalid project policy/
  );
  const { ci: legacyCi, ...active } = oldEntry.providerOverrides;
  const migrated = { ...oldEntry, providerOverrides: active, legacyCi };
  await assert.rejects(
    client.post('/projects', {
      ...migrated,
      providerOverrides: { ...active, ci: { workfows: ['CI'] } },
    }),
    /Invalid project policy/
  );
  await assert.rejects(
    client.post('/projects', {
      ...migrated,
      providerOverrides: { ...active, ci: { observe: false } },
    }),
    /Use either legacyCi or providerOverrides.ci/
  );
  const viewer = await services.tokens.create({
    label: 'seed-viewer',
    role: 'observer',
  });
  const readClient = createClient({
    kind: 'http',
    url: daemon.url,
    token: viewer.token,
  });
  await assert.rejects(readClient.post('/projects', migrated), {
    code: 'E_FORBIDDEN',
  });

  await t.test(
    'PATCH legacyCi only, model=old-model, observe=false',
    async () => {
      const current = await projects.create({
        ...input,
        providerOverrides: { ...providerOverrides, ci: { workflows: ['CI'] } },
      });
      const updated = await client.patch(`/projects/${current.id}`, {
        legacyCi,
      });
      assert.deepEqual(updated.providerOverrides, providerOverrides);
      const reexported = await exportSeed(client, {});
      assert.deepEqual(reexported.projects, seed.projects);
      await projects.remove(current.id);
    }
  );

  for (const [format, document] of Object.entries({
    'exported legacyCi': seed,
    'older providerOverrides.ci moved to legacyCi': {
      ...seed,
      projects: [migrated],
    },
  })) {
    for (const mode of ['bootstrap', 'import', 'import --force']) {
      await t.test(`${mode}, ${format}`, async () => {
        if (mode === 'import --force') {
          await projects.create({
            ...input,
            providerOverrides: { ci: { observe: false } },
          });
        }

        if (mode === 'bootstrap') {
          const report = await applySeed({ services, seed: document });
          assert.deepEqual(report.projects, ['legacy']);
        } else {
          const flags = mode === 'import --force' ? ['--force'] : [];
          const restored = await cli(
            ['config', 'import', '-', ...flags, '--json'],
            {
              env,
              stdin: JSON.stringify(document),
            }
          );
          assert.equal(restored.code, 0, restored.stderr);
          assert.deepEqual(restored.json().projects, ['legacy']);
        }

        const live = await client.get('/projects/legacy');
        assert.deepEqual(live.providerOverrides, providerOverrides);
        assert.equal(live.ci.settings.observe, true);
        const reexported = await exportSeed(client, {});
        assert.deepEqual(reexported.projects, seed.projects);
        await projects.remove(live.id);
      });
    }
  }
});

it('retries an expired manual refresh after the App cooldown and stops on denial', async () => {
  await using t = await createTestServices();
  const { services, clock } = t;
  const p = await setup(services, APP_KEY);
  const { ctx, state } = appHost(t);
  await poll(ctx, true);
  clock.advance(7200000);
  state.installation = 429;
  await services.ci.schedule(p.id);
  await poll(ctx);
  clock.advance(89999);
  await services.ci.schedule(p.id, b);
  await poll(ctx);
  assert.equal(state.lookups, 2);
  clock.advance(1);
  Object.assign(state, {
    installation: 200,
    status: 'completed',
    conclusion: 'success',
  });
  await poll(ctx);
  const refreshed = await main(services, p.id);
  assert.equal(refreshed?.green, a);
  assert.equal(refreshed?.problem, undefined);

  state.installation = 401;
  clock.advance(300000);
  await poll(ctx);
  const denied = await main(services, p.id);
  assert.match(denied?.problem ?? '', /needs Actions: read/);
  const lookups = state.lookups;
  clock.advance(7200000);
  await poll(ctx, true);
  assert.equal(state.lookups, lookups);
});

it('respects both rate headers and stops on missing scope until manual refresh', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const p = await setup(s);
  const { fetch, state } = fake();
  const ctx = { services: s, host: hostDeps(t, { fetch }) };
  state.code = 429;
  await poll(ctx, true);
  clock.advance(100000);
  await s.ci.schedule(p.id);
  await poll(ctx);
  assert.equal(state.calls, 1);
  clock.advance(20000);
  state.code = 403;
  await poll(ctx);
  const denied = await main(s, p.id);
  assert.match(denied?.problem ?? '', /needs Actions: read/);
  clock.advance(7200000);
  await poll(ctx, true);
  assert.equal(state.calls, 2);
  state.code = 200;
  state.empty = true;
  await s.ci.schedule(p.id);
  await poll(ctx);
  const absent = await main(s, p.id);
  assert.equal(absent?.current?.state, 'none');
  assert.equal(absent?.problem, undefined);
  clock.advance(600000);
  await poll(ctx);
  assert.equal(state.runs, 2);
  clock.advance(300000);
  await poll(ctx);
  assert.equal(state.runs, 2);
});

it('restores the incident when a landed commit registers its runs late', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const p = await setup(s);
  const { fetch, state } = fake();
  const ctx = { services: s, host: hostDeps(t, { fetch }) };
  Object.assign(state, { status: 'completed', conclusion: 'failure' });
  await poll(ctx, true);
  const before = await s.ci.red(null);
  assert.equal(before[0]?.sha, a);

  Object.assign(state, { sha: b, empty: true });
  await s.ci.landed(p.id, 'main');
  await poll(ctx);
  const landed = await main(s, p.id);
  assert.equal(landed?.current?.state, 'none');

  state.empty = false;
  clock.advance(15000);
  await poll(ctx);
  const after = await s.ci.red(null);
  assert.deepEqual(
    after.map(incident => incident.sha),
    [b]
  );
});

it('stops reading a branch without CI after ten minutes', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  await setup(s);
  const { fetch, state } = fake();
  const ctx = { services: s, host: hostDeps(t, { fetch }) };
  state.empty = true;
  await poll(ctx, true);
  for (let elapsed = 0; elapsed < 7200000; elapsed += 5000) {
    clock.advance(5000);
    await poll(ctx);
  }
  assert.equal(state.runs, 5);
});

it('stops after two hours and ignores cancelled or unselected workflows', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const p = await setup(s);
  const { fetch, state } = fake();
  const ctx = { services: s, host: hostDeps(t, { fetch }) };
  await poll(ctx, true);
  clock.advance(7200000);
  await poll(ctx);
  assert.equal(state.runs, 1);
  state.status = 'completed';
  state.conclusion = 'cancelled';
  await s.ci.schedule(p.id);
  await poll(ctx);
  const cancelled = await main(s, p.id);
  assert.equal(cancelled?.current?.state, 'cancelled');
  await s.projects.update(p.id, {
    providerOverrides: { ci: { workflows: ['Lint'] } },
  });
  await poll(ctx, true);
  const filtered = await main(s, p.id);
  assert.equal(filtered?.current?.state, 'none');
  const notices = await inbox(s);
  assert.deepEqual(notices, []);
});

it('scrubs tokens before clipping log text', () => {
  const text = excerpt(log, { id: 7, name: 'Build', steps: [] }, secret);
  assert.match(text, /test failed \[redacted\]/);
  assert.doesNotMatch(text, /ghp_|hidden|credential/);
  assert.ok(
    excerpt('x'.repeat(10000), { id: 7, name: 'test', steps: [] }, secret)
      .length <= 4000
  );
});

it('verifies the live tip and queues an audited normal job with scrubbed evidence', async () => {
  const { fetch, state } = fake();
  await using d = await startTestDaemon({
    modules: [createGitModule({ fetch })],
  });
  const p = await setup(d.services);
  const ctx = { services: d.services, host: hostDeps(d.daemon.ctx, { fetch }) };
  Object.assign(state, { status: 'completed', conclusion: 'success' });
  await poll(ctx, true);
  const path = '/api/v1/projects/demo/ci/';
  const refresh = await d.adminFetch(`${path}refresh`, {
    method: 'POST',
    body: {},
  });
  await expectJson(refresh, 200);
  Object.assign(state, { sha: b, conclusion: 'failure' });
  await poll(ctx);
  const request = { method: 'POST', body: { sha: b } };
  const response = await d.adminFetch(`${path}fix`, request);
  const job = await expectJson(response, 201);
  assert.equal(job.mode, 'rw');
  assert.equal(job.baseRef, 'main');
  assert.equal(job.projectId, p.id);
  for (const field of [
    a,
    b,
    'regression test',
    'Unit tests',
    'Linux',
    'test failed',
    '+ changed',
    '[redacted]',
  ]) {
    assert.ok(job.prompt.includes(field), field);
  }
  assert.doesNotMatch(
    job.prompt,
    /ghp_|github_pat_|credential|hidden|before|after/
  );
  const audit = await d.services.audit.list({ action: 'ci.fix' });
  assert.equal(audit[0].target, job.id);

  // Its person may land a fix a program of theirs asked for.
  const person = await d.services.people.create({
    name: 'Olga',
    roles: ['owner'],
  });
  const { id: tokenId, token } = await d.services.tokens.createFor({
    personId: person.id,
    label: 'n8n',
    permissions: ['queue'],
  });
  const asked = await d.httpFetch(`${path}fix`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(request.body),
  });
  const theirs = await expectJson(asked, 201);
  assert.equal(theirs.createdBy, `person:${person.id}`);
  assert.equal(theirs.metadata.tokenId, tokenId);

  // The orchestrator is held to what `queue_enqueue` allows it.
  const observer = await d.services.people.create({
    name: 'Otto',
    roles: ['observer'],
  });
  const chat = await d.services.requests.post({
    title: 'CI is red',
    text: 'fix it',
    source: 'chat',
    fromLabel: 'chat:Otto',
    personId: observer.id,
  });
  const orchestrator = await d.services.tokens.create({
    label: 'orchestrator',
    role: 'orchestrator',
    scope: 'orchestrator:main',
  });
  const passedOn = {
    method: 'POST',
    headers: {
      authorization: `Bearer ${orchestrator.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(request.body),
  };
  const refused = await d.httpFetch(`${path}fix`, passedOn);
  const { error } = await expectJson(refused, 403);
  assert.match(error.message, /may not request jobs in demo/);
  await d.services.requests.close(chat.id, { by: 'cli' });
  const own = await d.httpFetch(`${path}fix`, passedOn);
  await expectJson(own, 201);

  state.sha = a;
  const moved = await d.adminFetch(`${path}fix`, request);
  await expectJson(moved, 409);
});

/** @param {string} url - Request
 * @param {{code:number,sha:string,conclusion:string}} data - Fake host state
 * @returns {Response | undefined}
 */
function other(url, { code, sha, conclusion }) {
  if (code === 429) {
    return new Response(null, {
      status: 429,
      headers: {
        'retry-after': '90',
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(Date.UTC(2026, 0, 1) / 1000 + 120),
      },
    });
  }
  if (code !== 200) {
    return Response.json(
      { message: 'Resource not accessible by integration' },
      { status: code }
    );
  }
  if (url.endsWith('/branches/main')) {
    return Response.json({ commit: { sha } });
  }
  if (url.includes('runs?branch=')) {
    return Response.json({ workflow_runs: [] });
  }
  if (url.includes('check-runs')) {
    return Response.json({ check_runs: [] });
  }
  if (url.includes('/jobs?')) {
    return Response.json({
      jobs: [{ id: 7, name: 'Linux', conclusion, steps: [step] }],
    });
  }
  if (url.endsWith('/jobs/7/logs')) {
    return Response.redirect('https://logs.blob.core.windows.net/test', 302);
  }
  if (url.includes('/compare/')) {
    return Response.json({
      files: [{ filename: 'app.mjs', patch: '+ changed github_pat_fake' }],
    });
  }
}

for (const status of ['completed', 'queued']) {
  it(`invalidates ${status} CI results when workflow selection changes`, async () => {
    await using t = await createTestServices();
    const { services: s } = t;
    const p = await setup(s);
    const { fetch, state } = fake();
    state.status = status;
    state.conclusion = status === 'completed' ? 'success' : '';
    const ctx = { services: s, host: hostDeps(t, { fetch }) };
    await s.ci.schedule(p.id, a);
    await poll(ctx);
    const key = p.id + a;
    const before = await s.ci.results([a]);
    assert.equal(before.get(key)?.runs[0].name, 'Build');
    await s.projects.update(p.id, {
      providerOverrides: { ci: { workflows: ['Test'] } },
    });
    const changed = await s.ci.results([a]);
    assert.equal(changed.has(key), false);
    await s.ci.schedule(p.id, a);
    await poll(ctx);
    const after = await s.ci.results([a]);
    assert.equal(after.get(key)?.runs.length, 0);
  });
}

it('retires a red incident on a transient 403 and backs off until recovery', async () => {
  await using t = await createTestServices();
  const { services, clock } = t;
  const p = await setup(services);
  const { fetch, state } = fake();
  let blocked = false;
  const host = hostDeps(t, {
    fetch: async (url, init) =>
      blocked && url.includes('/branches/')
        ? new Response(null, { status: 403 })
        : fetch(url, init),
  });
  const ctx = { services, host };
  Object.assign(state, { status: 'completed', conclusion: 'failure' });
  const at = clock.now();
  await poll(ctx, true);
  blocked = true;
  state.sha = b;
  clock.advance(300000);
  await poll(ctx);
  const interrupted = await main(services, p.id);
  assert.equal(interrupted?.current, undefined);
  assert.equal(interrupted?.red, undefined);
  assert.deepEqual(interrupted?.last, { sha: a, state: 'failing', at });
  assert.match(interrupted?.problem ?? '', /Retrying/);
  const notices = await inbox(services);
  assert.deepEqual(notices, []);
  clock.advance(300000);
  await poll(ctx);
  blocked = false;
  state.conclusion = 'success';
  clock.advance(599999);
  await poll(ctx, true);
  const waiting = await main(services, p.id);
  assert.equal(waiting?.current, undefined);
  clock.advance(1);
  await poll(ctx);
  const fresh = await main(services, p.id);
  assert.equal(fresh?.current?.sha, b);
  assert.equal(fresh?.current?.state, 'passing');
  assert.equal(fresh?.last, undefined);
});

it('clears red on a queued replacement and invalidates a confirmed landing immediately', async () => {
  await using t = await createTestServices();
  const { services, clock } = t;
  const p = await setup(services);
  const { fetch, state } = fake();
  const ctx = { services, host: hostDeps(t, { fetch }) };
  Object.assign(state, { status: 'completed', conclusion: 'failure' });
  await poll(ctx, true);
  Object.assign(state, { sha: b, status: 'queued', conclusion: '' });
  clock.advance(300000);
  await poll(ctx);
  const queued = await main(services, p.id);
  assert.equal(queued?.current?.state, 'queued');
  assert.equal(queued?.red, undefined);
  await services.ci.landed(p.id, 'main');
  const moved = await main(services, p.id);
  assert.equal(moved?.current, undefined);
  assert.equal(moved?.last?.sha, b);
});

it('hides a legacy denied snapshot before polling and rechecks it on startup', async () => {
  await using t = await createTestServices();
  const { services } = t;
  const p = await setup(services);
  const { fetch, state } = fake();
  const ctx = { services, host: hostDeps(t, { fetch }) };
  Object.assign(state, { status: 'completed', conclusion: 'failure' });
  await poll(ctx, true);
  await services.ci.schedule(p.id);
  const [watch] = await services.ci.due();
  await services.ci.save(
    watch,
    {
      ...watch.snapshot,
      observedAt: undefined,
      problem: 'CI needs Actions: read.',
    },
    null
  );
  const mains = await services.ci.mains();
  const view = withCi(p, mains);
  assert.ok('ci' in view);
  assert.equal(view.ci.current, undefined);
  assert.equal(view.ci.last?.sha, a);
  assert.equal(view.ci.last?.at, t.clock.now());
  const alerts = await inbox(services);
  assert.deepEqual(alerts, []);
  Object.assign(state, { sha: b, conclusion: 'success' });
  await poll(ctx, true);
  const recovered = await main(services, p.id);
  assert.equal(recovered?.current?.sha, b);
});
