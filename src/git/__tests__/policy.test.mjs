import assert from 'node:assert/strict';
import { mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { gitPolicySchema } from '#config/sections/git-policy.mjs';
import { instanceSchema } from '#config/sections/system.mjs';
import { invalid } from '#core/errors.mjs';
import { runCommand } from '#core/process.mjs';
import { runGitHooks } from '#executor/git-hooks.mjs';
import { checkProtection } from '#executor/push.mjs';
import { deliverBranch } from '#executor/save-branch.mjs';
import { createSupervisor } from '#executor/supervisor.mjs';
import { cleanup } from '#git/branches/cleanup.mjs';
import { watchPush } from '#git/branches/ownership.mjs';
import { deliver, refreshPulls } from '#git/delivery.mjs';
import { doctorChecks } from '#git/doctor.mjs';
import { buildGrant } from '#git/grant.mjs';
import { hostDeps } from '#git/host-deps.mjs';
import { deliveryFor, effectivePolicy, renderBody } from '#git/policy.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { createTestServices } from '#test/services.mjs';

/** @import { LaunchSpec } from '#executor/types.d.ts' */

const source = 'https://github.com/acme/demo.git';
const name = 'vespiary/j_01ma5y04jy5szvrcrdfh45';
const sha = 'a'.repeat(40);
const branch = { name, commit: { sha }, protected: false };
const receipt = {
  source,
  branch: name,
  commit: sha,
  observedAt: Date.now(),
  observedSha: sha,
  creationId: 1,
};
const creation = {
  id: 1,
  ref: `refs/heads/${name}`,
  before: '0'.repeat(40),
  after: sha,
  pushed_at: new Date().toISOString(),
};

it('pins the push activity and invalidates on a later not-found response', async test => {
  await using t = await createTestServices();
  const project = await t.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source,
  });
  const api = 'https://api.github.com';

  const account = {
    kind: /** @type {const} */ ('https'),
    host: 'github.com',
    password: 'fake',
    username: 'x',
    expiresAt: null,
  };
  const protection = { type: /** @type {const} */ ('github'), api };
  const observer = watchPush(t.services, project.id, 'j_test', {
    pushProject: { ...project, protection },
    transport: account,
    identity: null,
    signing: null,
    notes: [],
    tools: null,
  });
  assert.ok(observer);
  const started = Date.now();
  const fake = createFakeHost({
    [`GET ${api}/repos/acme/demo/activity`]: {
      body: [{ ...creation, pushed_at: new Date(started).toISOString() }],
    },
  });
  test.mock.method(globalThis, 'fetch', fake.fetch);
  await observer(name, sha, started);
  const key = JSON.stringify([project.id, source, name]);
  const saved = await t.services.kv.get('git-created', key);
  assert.equal(saved.creationId, creation.id);
  assert.equal(saved.observedSha, sha);
  assert.ok(saved.observedAt >= started);
  const active = [{ type: 'required_signatures' }, { type: 'creation' }];
  const host = createFakeHost({
    [`GET ${api}/repos/acme/demo/branches/${encodeURIComponent(name)}`]: {
      body: { ...branch, protected: true },
    },
    [`GET ${api}/repos/acme/demo/rules/branches/${encodeURIComponent(name)}`]: {
      body: active,
    },
    [`POST ${api}/graphql`]: {
      body: {
        data: {
          repository: {
            branchProtectionRules: {
              nodes: [],
              pageInfo: { hasNextPage: false },
            },
          },
        },
      },
    },
  });
  const target = {
    url: source,
    branch: name,
    exists: true,
    account,
    protection,
    observe: observer,
    expected: sha,
  };
  await checkProtection(target, host.fetch);
  active.push({ type: 'update' });
  await assert.rejects(checkProtection(target, host.fetch), /update/);
  active.pop();
  await assert.rejects(
    checkProtection({ ...target, expected: 'b'.repeat(40) }, host.fetch),
    /ownership/
  );
  await assert.rejects(
    checkProtection(
      {
        url: source,
        branch: name,
        exists: true,
        account,
        protection,
        observe: observer,
      },
      fake.fetch
    ),
    /cannot verify/
  );
  await observer(name, sha);
  const later = await t.services.kv.get('git-created', key);
  assert.equal(later.invalidated, true);
  await assert.rejects(checkProtection(target, host.fetch), /ownership/);
});

it('preserves defaults, uses ordered matches and never expands job text twice', () => {
  const policy = effectivePolicy(gitPolicySchema.parse({ retentionDays: 30 }), {
    gitPolicy: {
      delivery: 'rules',
      rules: [
        { path: '.github/', action: 'branch', human: true },
        {
          minFiles: 1,
          minLines: 4,
          approved: true,
          requester: 'owner',
          label: 'docs',
          target: 'main',
          kind: 'agent',
          action: 'merge-queue',
        },
      ],
    },
  });
  assert.equal(policy.retentionDays, 30);
  const facts = {
    kind: 'agent',
    approved: true,
    labels: ['docs'],
    requester: 'owner',
    paths: ['.github/a'],
    lines: 4,
    target: 'main',
  };
  assert.deepEqual(deliveryFor(policy, facts), {
    action: 'pull-request',
    human: true,
  });
  facts.paths = ['README.md'];
  assert.equal(deliveryFor(policy, facts).action, 'merge-queue');
  assert.equal(deliveryFor(policy, { ...facts, lines: 3 }).action, 'branch');
  assert.equal(
    renderBody('{why} {job} {reviews} {trailers}', {
      why: '@user {job}',
      job: 'link',
      reviews: 'R1',
      trailers: 'Assisted-by: Bot',
    }),
    '＠user {job} link R1 Assisted-by: Bot'
  );
});

it('accepts only supported merge preferences and never enables landing', () => {
  for (const mergeMethod of ['ff-only', 'rebase', 'squash', 'merge', 'keep']) {
    const policy = gitPolicySchema.parse({ landing: { mergeMethod } });
    assert.equal(policy.landing.mergeMethod, mergeMethod);
    assert.equal(policy.landing.requireSignature, true);
    assert.equal(policy.pullRequest.autoMerge, false);
  }
  assert.equal(
    gitPolicySchema.safeParse({ landing: { mergeMethod: 'force' } }).success,
    false
  );
});

it('scrubs dashboard credentials while preserving the job route', () => {
  const text = renderBody(
    '{why} {job} {trailers}',
    {
      job: 'j_1',
      why: 'https://demo:private@example.net',
      trailers: 'Assisted-by: glpat-private',
    },
    'https://admin:private@example.com/?token=private'
  );
  assert.doesNotMatch(text, /private/);
  assert.match(text, /example.com\/#\/jobs\/j_1/);
});

it('runs argv hooks in order, strips secrets, warns and blocks', async test => {
  await using t = await createTestServices();
  const cwd = join(t.paths.home, 'tree');
  await mkdir(cwd);
  await writeFile(join(cwd, 'marker'), 'visible');
  const secrets = ['login', 'provider', 'mcp'].map(file =>
    join(t.paths.home, file)
  );
  for (const path of secrets) {
    await writeFile(path, 'private');
  }
  const file = join(cwd, 'hook.log');
  await using log = await open(file, 'a');
  using supervisor = createSupervisor({
    cancelGraceMs: 100,
    stopFile: join(cwd, 'stop'),
  });
  const { prePush } = gitPolicySchema.parse({
    prePush: [
      {
        command: [
          '/bin/sh',
          '-c',
          'cat marker; env; for file do cat "$file" 2>/dev/null; done; exit 1',
          'hook',
          ...secrets,
        ],
        failure: 'warn',
      },
      { command: [process.execPath, '-e', 'process.exit(2)'], network: true },
    ],
  });
  const spec = /** @type {LaunchSpec} */ ({
    shared: true,
    cwd,
    prePush,
  });
  const run = test.mock.method(supervisor, 'run');
  const result = await runGitHooks(spec, supervisor, log, {
    SECRET: 'private',
  });
  assert.match(result ?? '', /block/);
  const [binary, argv, options] = run.mock.calls[0].arguments;
  assert.equal(binary, '/usr/bin/bwrap');
  assert.ok(argv.includes('--unshare-all'));
  assert.ok(!argv.includes('--share-net'));
  assert.ok(run.mock.calls[1].arguments[1].includes('--share-net'));
  assert.equal(options.env?.SECRET, undefined);
  assert.equal(options.env?.HOME, '/run/home');
  const text = await readFile(file, 'utf8');
  const probe = await runCommand(
    '/usr/bin/bwrap',
    [
      '--unshare-all',
      '--proc',
      '/proc',
      '--ro-bind',
      '/usr',
      '/usr',
      '--ro-bind-try',
      '/lib',
      '/lib',
      '--ro-bind-try',
      '/lib64',
      '/lib64',
      // A nested sandbox can permit namespaces but refuse the hook's proc mount.
      '--proc',
      '/proc',
      '/usr/bin/true',
    ],
    { timeoutMs: 5000, env: {} }
  );
  if (probe.code !== 0) {
    assert.doesNotMatch(text, /visible/);
  } else {
    assert.match(text, /visible/);
    assert.match(text, /HOME=\/run\/home/);
    assert.match(text, /TMPDIR=\/run\/scratch/);
  }
  assert.match(text, /warn/);
  assert.doesNotMatch(text, /private/);
  const refused = await runGitHooks(
    { ...spec, shared: false },
    supervisor,
    log,
    {}
  );
  assert.match(refused ?? '', /isolated/);
});

it('opens one mention-free PR and follows the host merge', async () => {
  await using t = await createTestServices();
  const project = await t.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source,
    defaultBranch: 'main',
    providerOverrides: { gitPolicy: { delivery: 'pull-request' } },
  });
  await t.services.git.createAccount({
    label: 'gh',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    secret: 'fake',
    isDefault: true,
  });
  const job = await t.services.queue.enqueue(
    {
      project: 'demo',
      title: 'why @owner password=private ghp_private',
      prompt: 'private',
      provider: 'claude',
    },
    { by: 'cli' }
  );
  const lease = await t.services.queue.lease({ nodeId: 'n_git' });
  assert.ok(lease);
  const key = JSON.stringify([project.id, source, name]);
  await t.services.kv.set('git-created', key, { ...receipt, jobId: job.id });
  const root = 'https://api.github.com/repos/acme/demo';
  let gone = false;
  const opened = {
    number: 12,
    state: 'open',
    head: { sha, ref: name },
    base: { ref: 'main' },
    merged_at: null,
  };
  const fake = createFakeHost({
    [`GET ${root}/compare/main...${sha}`]: {
      body: { files: [{ filename: 'a', changes: 2 }] },
    },
    [`GET ${root}/branches/${encodeURIComponent(name)}`]: () =>
      gone
        ? { status: 404 }
        : {
            body: {
              commit: {
                sha,
                commit: {
                  message:
                    'Change @owner https://u:private@example.org ghp_private\nAssisted-by: token=private',
                },
              },
            },
          },
    [`GET ${root}/pulls`]: {
      body: [{ ...opened, number: 13, base: { ref: 'old' } }],
    },
    [`POST ${root}/pulls`]: { body: opened },
    [`GET ${root}/pulls/12`]: {
      body: { ...opened, state: 'closed', merged_at: '2026-12-19' },
    },
  });
  const ctx = /** @type {Parameters<typeof cleanup>[0]} */ (
    /** @type {unknown} */ ({
      ...t,
      host: hostDeps(t, fake),
      isLeader: () => true,
    })
  );
  assert.equal(
    instanceSchema.safeParse({ publicUrl: 'https://u:private@example.org' })
      .success,
    false
  );
  const pullRequest = await deliver(ctx, job, name, sha);
  assert.deepEqual(pullRequest, { number: 12, state: 'open' });
  const posts = fake.calls.filter(call => call.method === 'POST');
  assert.equal(posts.length, 1);
  assert.doesNotMatch(JSON.stringify(posts[0].body), /@|private/);
  await t.services.queue.complete(job.id, lease.leaseToken, {
    exitCode: 0,
    metadata: { pullRequest },
  });
  gone = true;
  for (const status of ['superseded', 'approved']) {
    await t.services.eventsLog.append('alert', {
      subject: { kind: 'job', id: job.id },
      data: { kind: 'review.autopilot', workId: job.id, status, cta: 'Land' },
    });
  }
  await refreshPulls(ctx);
  const told = t.eventsOf('job.updated').map(({ data }) => data);
  assert.deepEqual(told, [{ jobIds: [job.id], projectIds: [job.projectId] }]);
  const missing = await t.services.kv.get('git-created', key);
  assert.equal(missing.invalidated, true);
  const saved = await t.services.jobs.get(job.id);
  assert.equal(saved.metadata.pullRequest.state, 'merged');
  const left = await t.services.eventsLog.recent({ alerts: 'open' });
  assert.deepEqual(
    left.map(e => e.data.status),
    ['superseded']
  );
});

it('keeps one pull request and one notice for all rounds of a job', async () => {
  await using t = await createTestServices();
  const project = await t.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source,
    defaultBranch: 'main',
    providerOverrides: { gitPolicy: { delivery: 'pull-request' } },
  });
  await t.services.git.createAccount({
    label: 'gh',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    secret: 'fake',
    isDefault: true,
  });
  const root = 'https://api.github.com/repos/acme/demo';
  const next = 'b'.repeat(40);
  const late = 'c'.repeat(40);
  let tip = sha;
  /** @type {string | null} */
  let merged = null;
  let opened = 0;
  /**
   * The pull request as the host has it now.
   * @returns {{ number: number; state: string; head: { sha: string; ref: string; }; base: { ref: string; }; merged_at: string | null; }}
   */
  const pull = () => ({
    number: 12,
    state: merged ? 'closed' : 'open',
    head: { sha: merged ?? tip, ref: name },
    base: { ref: 'main' },
    merged_at: merged ? '2026-12-19' : null,
  });
  const files = { body: { files: [{ filename: 'a', changes: 2 }] } };
  const fake = createFakeHost({
    [`GET ${root}/compare/main...${sha}`]: files,
    [`GET ${root}/compare/main...${next}`]: files,
    [`GET ${root}/compare/main...${late}`]: files,
    [`GET ${root}/branches/${encodeURIComponent(name)}`]: () => ({
      body: { commit: { sha: tip, commit: { message: 'Change' } } },
    }),
    [`GET ${root}/pulls`]: () => ({ body: opened ? [pull()] : [] }),
    [`POST ${root}/pulls`]: () => {
      opened += 1;
      return { body: pull() };
    },
    [`GET ${root}/pulls/12`]: () => ({ body: pull() }),
  });
  const ctx = /** @type {Parameters<typeof cleanup>[0]} */ (
    /** @type {unknown} */ ({
      ...t,
      host: hostDeps(t, fake),
      isLeader: () => true,
    })
  );
  const key = JSON.stringify([project.id, source, name]);
  const rounds = [];
  for (const commit of [sha, next]) {
    const job = await t.services.queue.enqueue(
      { project: 'demo', title: 'work', prompt: 'work', provider: 'claude' },
      { by: 'cli' }
    );
    const lease = await t.services.queue.lease({ nodeId: 'n_git' });
    assert.ok(lease);
    if (!rounds.length) {
      await t.services.kv.set('git-created', key, {
        ...receipt,
        jobId: job.id,
      });
    }
    tip = commit;
    const pullRequest = await deliver(ctx, job, name, commit);
    assert.deepEqual(pullRequest, { number: 12, state: 'open' });
    await t.services.queue.complete(job.id, lease.leaseToken, {
      exitCode: 0,
      metadata: { pullRequest },
    });
    rounds.push(job);
  }
  assert.equal(opened, 1);

  merged = next;
  const quick = await deliver(ctx, rounds[1], name, next);
  assert.deepEqual(quick, { number: 12, state: 'merged', mergedHead: next });
  await refreshPulls(ctx);
  for (const { id } of rounds) {
    const { metadata } = await t.services.jobs.get(id);
    assert.deepEqual(metadata.pullRequest, {
      number: 12,
      state: 'merged',
      mergedHead: next,
    });
  }
  const notices = await t.services.eventsLog.list({ types: ['alert'] });
  assert.equal(notices.length, 1);

  tip = late;
  // A push that creates the branch again also writes a new receipt.
  for (const commit of [sha, late]) {
    await t.services.kv.set('git-created', key, { ...receipt, commit });
    await assert.rejects(
      deliver(ctx, rounds[1], name, late),
      /merged before this commit/
    );
  }
});

it('remembers a pull request whose reviewer the host refuses', async () => {
  await using t = await createTestServices();
  const { id: project } = await t.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source,
    defaultBranch: 'main',
    providerOverrides: {
      gitPolicy: {
        delivery: 'pull-request',
        pullRequest: { reviewers: ['gone'] },
      },
    },
  });
  await t.services.git.createAccount({
    label: 'gh',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    secret: 'fake',
    isDefault: true,
  });
  const job = await t.services.queue.enqueue(
    { project: 'demo', title: 'work', prompt: 'work', provider: 'claude' },
    { by: 'cli' }
  );
  await t.services.kv.set(
    'git-created',
    JSON.stringify([project, source, name]),
    {
      ...receipt,
      jobId: job.id,
    }
  );
  const root = 'https://api.github.com/repos/acme/demo';
  const fake = createFakeHost({
    [`GET ${root}/compare/main...${sha}`]: {
      body: { files: [{ filename: 'a', changes: 2 }] },
    },
    [`GET ${root}/branches/${encodeURIComponent(name)}`]: {
      body: { commit: { sha, commit: { message: 'Change' } } },
    },
    [`GET ${root}/pulls`]: { body: [] },
    [`POST ${root}/pulls`]: {
      body: {
        number: 12,
        state: 'open',
        head: { sha, ref: name },
        base: { ref: 'main' },
        merged_at: null,
      },
    },
    [`POST ${root}/pulls/12/requested_reviewers`]: { status: 422 },
  });
  const ctx = /** @type {Parameters<typeof cleanup>[0]} */ (
    /** @type {unknown} */ ({
      ...t,
      host: hostDeps(t, fake),
      isLeader: () => true,
    })
  );
  await assert.rejects(deliver(ctx, job, name, sha), /422/);
  const known = await t.services.jobs.hasPull(project, [name]);
  assert.equal(known, true);
});

it('opens no pull request for the merge queue’s own branches', async () => {
  await using t = await createTestServices();
  await t.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source,
    providerOverrides: { gitPolicy: { delivery: 'pull-request' } },
  });
  const job = await t.services.queue.enqueue(
    { project: 'demo', title: 'work', prompt: 'work' },
    { by: 'cli' }
  );
  const runtime = /** @type {Parameters<typeof deliverBranch>[0]} */ (
    /** @type {unknown} */ ({
      ctx: { ...t, config: { cluster: { mode: 'standalone' } } },
    })
  );
  // Nothing was pushed, so a try to deliver ends in an alert.
  for (const [createdBy, alerts] of /** @type {const} */ ([
    ['merge-queue', 0],
    ['cli', 1],
  ])) {
    const item = /** @type {Parameters<typeof deliverBranch>[1]} */ (
      /** @type {unknown} */ ({
        id: job.id,
        state: { job: { ...job, createdBy, metadata: { mergeHead: sha } } },
      })
    );
    await deliverBranch(runtime, item, {
      mergeBranch: name,
      commit: sha,
      pushed: true,
    });
    const raised = await t.services.eventsLog.list({ types: ['alert'] });
    assert.equal(raised.length, alerts, createdBy);
  }
});

it('opens no pull request for work that ran only the shorter checks', async () => {
  await using t = await createTestServices();
  const project = await t.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source,
  });
  const job = await t.services.queue.enqueue(
    { project: 'demo', title: 'work', prompt: 'work' },
    { by: 'cli' }
  );
  const runtime = /** @type {Parameters<typeof deliverBranch>[0]} */ (
    /** @type {unknown} */ ({
      ctx: { ...t, config: { cluster: { mode: 'standalone' } } },
    })
  );
  const item = /** @type {Parameters<typeof deliverBranch>[1]} */ (
    /** @type {unknown} */ ({
      id: job.id,
      state: { job: { ...job, jobChecks: [['npm', 'run', 'test:changed']] } },
    })
  );
  // The settings can change while a job runs.
  for (const [delivery, alerts] of /** @type {const} */ ([
    ['branch', 0],
    ['pull-request', 1],
    ['rules', 2],
  ])) {
    await t.services.projects.update(project.id, {
      providerOverrides: { gitPolicy: { delivery } },
    });
    await deliverBranch(runtime, item, {
      mergeBranch: name,
      commit: sha,
      pushed: true,
    });
    const raised = await t.services.eventsLog.list({ types: ['alert'] });
    assert.equal(raised.length, alerts, delivery);
    for (const { data } of raised) {
      assert.match(String(data.text), /no pull request.*mergeQueue\.jobChecks/);
    }
  }
});

it('refuses damaged settings before granting, enqueueing, delivering or deleting', async () => {
  await using t = await createTestServices();
  const project = await t.services.projects.create({
    name: 'damaged',
    sourceKind: 'git',
    source,
  });
  const input = { project: project.id, title: 'work', prompt: 'work' };
  const job = await t.services.queue.enqueue(input, { by: 'cli' });
  const fake = createFakeHost({});
  const ctx = /** @type {Parameters<typeof cleanup>[0]} */ (
    /** @type {unknown} */ ({ ...t, host: hostDeps(t, fake) })
  );

  for (const raw of [
    '{',
    'null',
    '[]',
    '{"gitPolicy":"off"}',
    '{"protectedBranches":null}',
    '{"mergeQueue":null}',
    '{"land":{"baseBranches":[1]}}',
    '{"gitPolicy":{"deleteMerged":"false"}}',
  ]) {
    await t.store.run('UPDATE projects SET provider_overrides=? WHERE id=?', [
      raw,
      project.id,
    ]);
    const error = /Invalid stored project settings for damaged/;
    await assert.rejects(t.services.queue.enqueue(input, { by: 'cli' }), error);
    await assert.rejects(
      buildGrant(ctx, {
        jobId: job.id,
        projectId: project.id,
        purpose: 'push',
        mode: 'rw',
      }),
      error
    );
    await assert.rejects(deliver(ctx, job, name, sha), error);
    await assert.rejects(
      cleanup(ctx, { project: project.id, confirm: sha }, 'owner'),
      error
    );
  }

  assert.equal(fake.calls.length, 0);
  const checks = await doctorChecks(t.services, Date.now());
  assert.ok(
    checks.some(
      check => check.status === 'warn' && check.label.includes('damaged')
    )
  );
  const alerts = await t.services.eventsLog.list({ types: ['alert'] });
  assert.equal(
    alerts.filter(alert => alert.subjectId === project.id).length,
    1
  );
});

it('refuses new branches on hosts with unknown protection semantics', async () => {
  await assert.rejects(
    checkProtection(
      {
        url: source,
        branch: name,
        exists: false,
        protection: { api: 'https://api.github.com', type: 'generic' },
        account: {
          kind: 'https',
          host: 'github.com',
          password: 'fake',
          username: 'x',
          expiresAt: null,
        },
      },
      createFakeHost({}).fetch
    ),
    { message: `push refused: cannot verify branch protection for ${name}` }
  );
});

for (const [request, exists, graphql] of /** @type {const} */ ([
  ['an existing branch', true, false],
  ['the rules of a new branch', false, false],
  ['the classic rules of a new branch', false, true],
])) {
  it(`tells a host that is away from a refusal when it asks for ${request}`, async () => {
    for (const [error, code] of /** @type {const} */ ([
      [new Error('timeout'), 'E_UNAVAILABLE'],
      [invalid('Git host address is blocked'), 'E_CONFLICT'],
    ])) {
      await assert.rejects(
        checkProtection(
          {
            url: source,
            branch: name,
            exists,
            protection: { api: 'https://api.github.com', type: 'github' },
            account: {
              kind: 'https',
              host: 'github.com',
              password: 'fake',
              username: 'x',
              expiresAt: null,
            },
          },
          async url => {
            if (url.endsWith('/graphql') === graphql) {
              throw error;
            }
            return Response.json([]);
          }
        ),
        { code, message: /cannot verify branch protection for vespiary/ }
      );
    }
  });
}

for (const [limit, status, headers, body] of /** @type {const} */ ([
  ['403 without requests left', 403, { 'x-ratelimit-remaining': '0' }, {}],
  ['403 that says so', 403, {}, { message: 'secondary rate limit' }],
  ['429', 429, { 'retry-after': '60' }, {}],
  ['GraphQL error', 200, {}, { errors: [{ type: 'RATE_LIMITED' }] }],
  ['403 for good', 403, {}, { message: 'Forbidden' }],
])) {
  it(`waits out a rate limit during the protection check: ${limit}`, async () => {
    const code = limit === '403 for good' ? 'E_CONFLICT' : 'E_UNAVAILABLE';
    await assert.rejects(
      checkProtection(
        {
          url: source,
          branch: name,
          exists: false,
          protection: { api: 'https://api.github.com', type: 'github' },
          account: {
            kind: 'https',
            host: 'github.com',
            password: 'fake',
            username: 'x',
            expiresAt: null,
          },
        },
        async url =>
          'errors' in body && !url.endsWith('/graphql')
            ? Response.json([])
            : Response.json(body, { status, headers })
      ),
      { code, message: /cannot verify branch protection for vespiary/ }
    );
  });
}

it('requires a live unprotected destination on GitHub and GitLab', async () => {
  for (const type of /** @type {const} */ (['github', 'gitlab'])) {
    const host = `${type}.com`;
    const api =
      type === 'github'
        ? 'https://api.github.com'
        : 'https://gitlab.com/api/v4';
    const base =
      type === 'github'
        ? `${api}/repos/acme/demo`
        : `${api}/projects/acme%2Fdemo`;
    const endpoint = `${base}${type === 'github' ? '' : '/repository'}/branches/${encodeURIComponent(name)}`;
    const account = {
      kind: /** @type {const} */ ('https'),
      host,
      password: 'fake',
      username: 'x',
      expiresAt: null,
    };
    /** @param {unknown} body - Host response
     * @param {number} status - HTTP status
     * @param {string[]|null} patterns - Classic rules or denied access
     * @param {boolean} exists - Remote branch exists
     * @returns {Promise<void>}
     */
    const verify = (body, status = 200, exists = true, patterns = null) => {
      const rules =
        type === 'github'
          ? `${base}/rules/branches/${encodeURIComponent(name)}`
          : `${base}/protected_branches`;
      const route = exists ? endpoint : rules;
      const fake = createFakeHost({
        [`GET ${route}`]: { body, status },
        [`POST ${api}/graphql`]: {
          body: patterns
            ? {
                data: {
                  repository: {
                    branchProtectionRules: {
                      nodes: patterns.map(pattern => ({ pattern })),
                      pageInfo: { hasNextPage: false },
                    },
                  },
                },
              }
            : { errors: [{ message: 'Forbidden' }] },
        },
      });

      return checkProtection(
        {
          url: `https://${host}/acme/demo.git`,
          branch: name,
          exists,
          protection: { api, type },
          account,
        },
        fake.fetch
      );
    };
    await verify(branch);
    await assert.rejects(
      verify({ ...branch, protected: true }),
      /host protects/
    );
    await assert.rejects(verify({ name }), /cannot verify/);
    await assert.rejects(verify({}, 503), /cannot verify/);
    if (type === 'github') {
      await assert.rejects(
        verify([], 200, false),
        /cannot verify branch protection for vespiary/
      );
      for (const rule of ['vespiary/**', 'vespiary/j_*', '*']) {
        await assert.rejects(verify([], 200, false, [rule]), /host protects/);
      }
      await verify([], 200, false, ['main', 'release/**']);
      const signed = { type: 'required_signatures' };
      await verify([signed], 200, false, []);
      await verify(
        [
          signed,
          { type: 'update' },
          { type: 'deletion' },
          { type: 'non_fast_forward' },
          { type: 'required_linear_history' },
        ],
        200,
        false,
        []
      );
      await assert.rejects(
        verify([signed], 200, false, ['*']),
        /classic branch protection/
      );
      await assert.rejects(verify([signed], 200, false), /cannot verify/);
      for (const kind of [
        'creation',
        'pull_request',
        'required_status_checks',
        'future_rule',
      ]) {
        await assert.rejects(
          verify([signed, { type: kind }], 200, false, []),
          new RegExp(kind)
        );
      }
      await verify(
        [
          {
            type: 'required_status_checks',
            parameters: { do_not_enforce_on_create: true },
          },
        ],
        200,
        false,
        []
      );
      await assert.rejects(
        verify([null], 200, false, []),
        /unrecognized GitHub rule/
      );
    } else {
      await verify([{ name: 'main' }, { name: 'release/*' }], 200, false);
      await assert.rejects(
        verify([{ name: '*' }], 200, false),
        /host protects/
      );
    }
    await assert.rejects(
      verify([], 503, false),
      /cannot verify branch protection for/
    );
    await verify([], 200, false, []);
    await assert.rejects(
      verify([{ name: 'vespiary/*' }], 200, false),
      /host protects/
    );
  }
});
