import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { gitPolicySchema } from '#config/sections/git-policy.mjs';
import { instanceSchema } from '#config/sections/system.mjs';
import { runGitHooks } from '#executor/git-hooks.mjs';
import { checkProtection } from '#executor/push.mjs';
import { createSupervisor } from '#executor/supervisor.mjs';
import { cleanup, keepReason, preview } from '#git/cleanup.mjs';
import { deliver, refreshPulls } from '#git/delivery.mjs';
import { doctorChecks } from '#git/doctor.mjs';
import { buildGrant } from '#git/grant.mjs';
import { hostDeps } from '#git/host-deps.mjs';
import { watchPush } from '#git/ownership.mjs';
import { deliveryFor, effectivePolicy, renderBody } from '#git/policy.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { createTestServices } from '#test/services.mjs';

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

it('keeps protected, default, queue, foreign and moved refs', () => {
  assert.equal(keepReason(branch, [], receipt, source), null);
  for (const rule of [name, 'vespiary/*', `origin/${name}`]) {
    assert.equal(keepReason(branch, [rule], receipt, source), 'protected');
  }
  assert.equal(
    keepReason({ ...branch, protected: true }, [], receipt, source),
    'protected'
  );
  assert.equal(
    keepReason(branch, [], undefined, source),
    'creation unverified'
  );
  assert.equal(keepReason(branch, [], receipt, 'other'), 'creation unverified');
  assert.equal(
    keepReason(branch, [], { ...receipt, commit: 'other' }, source),
    'tip changed'
  );
  assert.equal(
    keepReason({ ...branch, name: 'vespiary/custom' }, [], receipt, source),
    'foreign name'
  );
});

it('previews only witnessed merged tips and defers host-managed deletions', async () => {
  await using t = await createTestServices();
  const fix = {
    ...branch,
    name: `${name}-r2`,
    commit: { sha: 'b'.repeat(40) },
  };
  for (const ref of [branch, fix]) {
    await t.services.kv.set(
      'git-created',
      JSON.stringify(['demo', source, ref.name]),
      { ...receipt, branch: ref.name, commit: ref.commit.sha }
    );
  }
  /** @param {string} url - Simulated GitHub request */
  const get = async url => {
    if (url.startsWith('/activity')) {
      return [creation];
    }
    if (url.startsWith('/branches')) {
      return [branch, fix];
    }
    return url.includes(sha)
      ? { status: 'behind', ahead_by: 0 }
      : { status: 'diverged', ahead_by: 1 };
  };
  const options = {
    projectId: 'demo',
    base: 'main',
    rules: ['main'],
    skip: null,
  };
  const plan = await preview(t.services, source, get, options);
  assert.deepEqual(plan.remove, [branch]);
  assert.deepEqual(plan.keep, [{ name: fix.name, reason: 'unmerged' }]);
  const unavailable = await preview(
    t.services,
    source,
    async url => {
      if (url.startsWith('/activity')) {
        return [];
      }
      return get(url);
    },
    options
  );
  assert.deepEqual(unavailable.remove, []);
  const hosted = await preview(t.services, source, get, {
    ...options,
    skip: 'host managed',
  });
  assert.deepEqual(hosted.remove, []);
});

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
});

it('never refreshes away absence or a gap longer than the ownership window', async () => {
  await using t = await createTestServices();
  const options = { projectId: 'demo', base: 'main', rules: [], skip: null };
  const key = JSON.stringify(['demo', source, name]);
  let visible = false;
  /** @param {string} url - Repository endpoint */
  const get = async url => {
    if (url.startsWith('/branches')) {
      return visible ? [branch] : [];
    }
    if (url.startsWith('/activity')) {
      return [creation];
    }
    return { status: 'behind', ahead_by: 0 };
  };
  assert.equal(gitPolicySchema.parse({}).ownershipMaxAgeMinutes, 60);
  await t.services.kv.set('git-created', key, receipt);
  await preview(t.services, source, get, options);
  visible = true;
  const again = await preview(t.services, source, get, options);
  assert.deepEqual(again.remove, []);
  assert.equal(again.keep[0].reason, 'ownership unverified');
  await t.services.kv.set('git-created', key, {
    ...receipt,
    observedAt: Date.now() - 61 * 60000,
  });
  for (let i = 0; i < 2; i++) {
    const stale = await preview(t.services, source, get, options);
    assert.deepEqual(stale.remove, []);
  }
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
  const spec = /** @type {import('#executor/types.d.ts').LaunchSpec} */ ({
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
  const probe = spawnSync(
    '/usr/bin/bwrap',
    [
      '--unshare-all',
      '--ro-bind',
      '/usr',
      '/usr',
      '--ro-bind-try',
      '/lib',
      '/lib',
      '--ro-bind-try',
      '/lib64',
      '/lib64',
      '/usr/bin/true',
    ],
    { timeout: 5000, env: {} }
  );
  if (probe.status !== 0) {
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

it('rebuilds the dry run and audits exactly the confirmed deletion', async () => {
  await using t = await createTestServices();
  const project = await t.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source,
  });
  await t.services.git.createAccount({
    label: 'gh',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    secret: 'fake',
    isDefault: true,
  });
  const key = JSON.stringify([project.id, source, name]);
  await t.services.kv.set('git-created', key, receipt);
  const root = 'https://api.github.com/repos/acme/demo';
  const live = { ...branch };
  const activity = { ...creation };
  const fake = createFakeHost({
    [`GET ${root}`]: {
      body: {
        full_name: 'acme/demo',
        default_branch: 'main',
        delete_branch_on_merge: false,
      },
    },
    [`GET ${root}/activity`]: { body: [activity] },
    [`GET ${root}/branches`]: {
      body: [live, { ...branch, name: 'vespiary/foreign' }],
    },
    [`GET ${root}/branches/${encodeURIComponent(name)}`]: { body: live },
    [`GET ${root}/compare/main...${sha}`]: {
      body: { ahead_by: 0, status: 'behind' },
    },
  });
  const ctx = /** @type {Parameters<typeof cleanup>[0]} */ (
    /** @type {unknown} */ ({ ...t, host: hostDeps(t, fake) })
  );
  /** @type {typeof branch[]} */
  const deleted = [];
  /** @type {NonNullable<Parameters<typeof cleanup>[3]>} */
  const remove = async (_url, ref) => {
    deleted.push(ref);
  };
  const input = { project: project.id };
  const plan = await cleanup(ctx, input, 'system', remove);
  assert.deepEqual(deleted, []);
  assert.deepEqual(plan.remove, [branch]);
  const confirmed = { ...input, confirm: plan.confirm };
  live.protected = true;
  await assert.rejects(
    cleanup(ctx, confirmed, 'system', remove),
    /plan changed/
  );
  assert.deepEqual(deleted, []);
  live.protected = false;
  await cleanup(ctx, confirmed, 'system', remove);
  assert.deepEqual(deleted, plan.remove);
  const entries = await t.services.audit.list({ action: 'git.branch.deleted' });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].target, project.id);
  const record = await t.services.kv.get('git-created', key);
  assert.equal(record, undefined);
  await t.services.kv.set('git-created', key, receipt);
  activity.id = 2;
  const recreated = await cleanup(ctx, input, 'system', remove);
  assert.deepEqual(recreated.remove, []);
  const invalid = await t.services.kv.get('git-created', key);
  assert.equal(invalid.invalidated, true);
  await assert.rejects(
    cleanup(ctx, confirmed, 'system', remove),
    /plan changed/
  );
  assert.equal(deleted.length, 1);
  const manual = await cleanup(ctx, input, 'owner', remove);
  assert.deepEqual(manual.remove, [
    { ...branch, reason: 'ownership unverified' },
  ]);
  await cleanup(ctx, { ...input, confirm: manual.confirm }, 'owner', remove);
  assert.equal(deleted.length, 2);
  const audit = await t.services.audit.list({ action: 'git.branch.deleted' });
  assert.ok(
    audit.some(
      entry =>
        entry.actor === 'owner' &&
        entry.data.ownership === 'ownership unverified'
    )
  );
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
  let removed = false;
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
      cleanup(ctx, { project: project.id, confirm: sha }, 'owner', async () => {
        removed = true;
      }),
      error
    );
  }
  assert.equal(removed, false);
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
