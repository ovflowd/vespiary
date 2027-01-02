import assert from 'node:assert/strict';
import { it } from 'node:test';

import { observeUpdate } from '#executor/publication-branch.mjs';
import { permissions } from '#src/githosts/catalogue.mjs';
import { setCiWrite } from '#src/githosts/ci-write.mjs';
import { replacePat, verifyConnection } from '#src/githosts/connection.mjs';
import { inspectApp } from '#src/githosts/github-app.mjs';
import { appKey } from '#test/app-key.mjs';
import { createTestServices } from '#test/services.mjs';

import { watchPush } from '../branches/ownership.mjs';
import { cancellationWorker } from '../ci/cancel-worker.mjs';
import { cancelReplaced } from '../ci/cancel.mjs';
import { connect, Limited } from '../ci/client.mjs';
import {
  nextReceipt,
  pending,
  replaced,
  repositoryKey,
} from '../ci/replaced.mjs';
import { accountSecret } from '../credentials.mjs';
import { githubRepository } from '../github-repository.mjs';
import { hostDeps } from '../host-deps.mjs';
import { QUEUE_NAMESPACE } from '../queue/constants.mjs';
import { updateBacklog } from '../queue/head.mjs';
import { defaultBranchKey, laneKey } from '../queue/policy.mjs';

/** @import { Lane } from '../queue/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */
/** @import { FetchLike } from '../types.d.ts' */
/** @import { PublicationTarget } from '#executor/types.d.ts' */

const sha = 'a'.repeat(40);
const next = 'b'.repeat(40);
const job = `j_${'1'.repeat(22)}`;
const branch = `vespiary/${job}`;
const run = {
  id: 1,
  head_branch: branch,
  head_sha: sha,
  status: 'queued',
  event: 'push',
  run_attempt: 1,
  name: 'Tests',
  path: '.github/workflows/test.yml',
  head_repository: { full_name: 'acme/demo' },
};
const task = {
  id: 7,
  name: 'unit',
  status: 'queued',
  head_sha: sha,
  run_id: 1,
};
const workflowJobs =
  'permissions: read-all\njobs:\n  unit:\n    runs-on: ubuntu-latest';
const branchTrigger = 'on: { push: { branches: ["vespiary/**"] } }';

/** @param {TestServices} t - Temporary primary
 * @param {string} [appSecret] - Use a test GitHub App key
 * @param {'token'|'oauth'} [method] - Non-App login method
 * @param {string} [host] - GitHub installation host
 * @returns {Promise<{ctx:Parameters<typeof cancelReplaced>[0],project:Project, api: Map<string,unknown>,calls:string[],warnings:unknown[], sweep:(commit?:string)=>Promise<void>}>} Controlled GitHub */
async function setup(t, appSecret, method = 'token', host = 'github.com') {
  const { services } = t;
  await services.git.createAccount({
    label: 'ci',
    host,
    hostType: 'github',
    ...(appSecret
      ? { method: 'github-app', appId: '123', secret: appSecret }
      : { method, secret: 'fake-account' }),
    isDefault: true,
  });
  if (host !== 'github.com') {
    const { hostname } = new URL(`https://${host}`);
    await services.settings.update('security', {
      gitHostAllowList: [hostname],
    });
    await services.git.updateAccount(
      'ci',
      {},
      {
        revision: 0,
        state: {
          baseUrl: `https://${host}`,
          auth: 'classic',
          selection: { ci: 'write' },
          inspection: {
            login: 'example',
            scopes: null,
            expiresAt: null,
            verifiedAt: 0,
            repositories: null,
            organizations: null,
            grants: [],
          },
          needs: {},
          requestedAt: null,
        },
      }
    );
  }
  const project = await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: `https://${host}/acme/demo.git`,
    defaultBranch: 'main',
  });
  /** @type {string[]} */
  const calls = [];
  /** @type {unknown[]} */
  const warnings = [];
  /** @type {Map<string,unknown>} */
  const api = new Map();
  api.set('', { default_branch: 'main' });
  api.set('/actions/runs', { total_count: 1, workflow_runs: [run] });
  api.set('/actions/runs/1', run);
  api.set('/actions/runs/1/jobs', { total_count: 1, jobs: [task] });
  api.set('/branches/main/protection/required_status_checks', { checks: [] });
  api.set('/rules/branches/main', []);
  api.set(`/commits/${sha}/branches-where-head`, []);
  api.set(`/contents/${run.path}`, {
    encoding: 'base64',
    content: Buffer.from(`${branchTrigger}\n${workflowJobs}`).toString(
      'base64'
    ),
  });
  api.set('/actions/runs/1/cancel', new Response(null, { status: 202 }));
  /** @type {FetchLike} */
  const fetch = async (url, init) => {
    const { pathname, search } = new URL(url);
    const path = pathname.replace(/^(?:\/api\/v3)?\/repos\/acme\/demo/, '');
    calls.push(`${init?.method} ${path}${search}`);
    const data = api.get(path);
    if (data instanceof Response) {
      return data.clone();
    }
    return Response.json(data ?? {}, { status: data ? 200 : 404 });
  };
  const ctx = /** @type {Parameters<typeof cancelReplaced>[0]} */ (
    /** @type {unknown} */ ({
      ...t,
      host: hostDeps(t, { fetch }),
      isLeader: () => true,
      log: { warn: (/** @type {unknown[]} */ ...args) => warnings.push(args) },
    })
  );
  /** Record a deletion and process the receipt.
   * @param {string} [commit] - Displaced commit */
  async function sweep(commit = sha) {
    await replaced(services.kv, project, branch, commit);
    await cancelReplaced(ctx);
  }
  return { ctx, project, api, calls, warnings, sweep };
}

it('records only a confirmed update and cancels only its still queued push', async () => {
  await using t = await createTestServices();
  const { project, ctx, api, calls, warnings } = await setup(t);
  const owner = await t.services.queue.enqueue(
    { project: project.id, title: 'Build', prompt: 'Build', mode: 'rw' },
    { by: 'test' }
  );
  const jobBranch = `vespiary/${owner.id}`;
  const publishedRun = { ...run, head_branch: jobBranch };
  api.set('/actions/runs/1', publishedRun);
  const times = { projectId: project.id, jobId: owner.id, now: Date.now };
  const observe = watchPush(t.services, times, {
    pushProject: project,
    transport: null,
    identity: null,
    signing: null,
    notes: [],
    tools: null,
  });
  const ref = `refs/heads/${jobBranch}`;
  const target = /** @type {PublicationTarget} */ ({
    observe,
    ref,
    commit: next,
    destination: { branch: jobBranch },
  });
  await observeUpdate(target, `=\tHEAD:${ref}`, sha);
  await replaced(t.services.kv, project, 'feature', sha);
  await cancelReplaced(ctx);
  assert.equal(calls.length, 0);
  await observeUpdate(target, ` \tHEAD:${ref}\tfast forward`, sha);
  const others = [
    { head_branch: 'main' },
    { head_sha: next },
    { status: 'waiting' },
    { status: 'completed' },
    { event: 'workflow_dispatch' },
    { event: 'pull_request' },
    { run_attempt: 2 },
    { name: 'Secret scan' },
    { path: '.github/workflows/gitleaks.yml' },
    { head_repository: { full_name: 'fork/demo' } },
  ];
  api.set('/actions/runs', {
    total_count: others.length + 1,
    workflow_runs: [
      ...others.map((fields, i) => ({ ...publishedRun, ...fields, id: i + 2 })),
      publishedRun,
    ],
  });
  await cancelReplaced(ctx);
  assert.equal(
    calls[0],
    `GET /actions/runs?branch=${encodeURIComponent(jobBranch)}&head_sha=${sha}&event=push&per_page=100&page=1`
  );
  assert.deepEqual(
    calls.filter(s => s.startsWith('POST')),
    ['POST /actions/runs/1/cancel']
  );
  assert.deepEqual(warnings, []);
  const remaining = await t.services.kv.keys(pending);
  assert.deepEqual(remaining, []);
});

for (const relation of /** @type {const} */ ([
  'verified fix parent',
  'recorded review root',
  'second managed fix on the first fix round branch',
  'unrelated round',
  'forged rerun metadata',
])) {
  it(`requires publication lineage for ${relation} at enqueue and primary and satellite receipt recording`, async () => {
    await using t = await createTestServices();
    const { project } = await setup(t);
    const { kv, queue } = t.services;
    const input = {
      project: project.id,
      title: 'Build',
      prompt: 'Build',
      mode: /** @type {const} */ ('rw'),
    };
    const actor = { by: 'test' };
    const owner = await queue.enqueue(input, actor);
    const lease = await queue.lease({ nodeId: 'primary' });
    assert.ok(lease);
    const base = `vespiary/${owner.id}`;
    await queue.markRunning(owner.id, lease.leaseToken, { branch: base });

    const managed =
      relation === 'second managed fix on the first fix round branch';
    const creator = managed ? { by: 'review-autopilot' } : actor;
    let parent = owner;
    let round = `${base}-r2`;
    if (managed) {
      await queue.complete(owner.id, lease.leaseToken, {
        metadata: { pushed: true, commit: 'c'.repeat(40), mergeBranch: base },
      });
      parent = await queue.enqueue({ ...input, parentId: owner.id }, creator);
      // The review manager stores the series root when it queues a fix.
      await t.store.run('UPDATE jobs SET review_root=? WHERE id=?', [
        owner.id,
        parent.id,
      ]);
      const first = await queue.lease({ nodeId: 'primary' });
      assert.equal(first?.id, parent.id);
      round = `vespiary/${parent.id}-r1`;
      await queue.markRunning(parent.id, first.leaseToken, { branch: round });
      await queue.complete(parent.id, first.leaseToken, {
        metadata: { pushed: true, commit: sha, mergeBranch: round },
      });
    }

    const related =
      relation !== 'unrelated round' && relation !== 'forged rerun metadata';
    const enqueue = () =>
      queue.enqueue(
        {
          ...input,
          branch: round,
          ...(related && { parentId: parent.id }),
          ...(relation === 'forged rerun metadata' && {
            metadata: { rerunOf: owner.id },
          }),
        },
        creator
      );
    let publisher;
    if (related) {
      publisher = await enqueue();
      assert.equal(publisher.branch, round);
      if (managed || relation === 'recorded review root') {
        // Model a managed continuation with only its saved series links left.
        await t.store.run(
          'UPDATE jobs SET review_root=?, review_series_id=NULL WHERE id=?',
          [owner.id, publisher.id]
        );
        if (!managed) {
          await t.store.run(
            "DELETE FROM job_relations WHERE job_id=? AND relation='fixOf'",
            [publisher.id]
          );
        }
      }
    } else {
      await assert.rejects(
        enqueue,
        /reserved round branch outside this job’s lineage/
      );
      publisher = await queue.enqueue(
        {
          ...input,
          ...(relation === 'forged rerun metadata' && {
            metadata: { rerunOf: owner.id },
          }),
        },
        actor
      );
    }
    const times = { projectId: project.id, jobId: publisher.id, now: Date.now };
    const observe = watchPush(t.services, times, {
      pushProject: project,
      transport: null,
      identity: null,
      signing: null,
      notes: [],
      tools: null,
    });
    const ref = `refs/heads/${round}`;
    const target = /** @type {PublicationTarget} */ ({
      observe,
      ref,
      commit: next,
      destination: { branch: round },
    });
    await observeUpdate(target, ` \tHEAD:${ref}\tfast forward`, sha);
    const keys = await kv.keys(pending);
    assert.equal(keys.length, Number(related));
    if (related) {
      const row = await kv.get(pending, keys[0]);
      assert.equal(row.branch, round);
      assert.equal(row.sha, sha);
      await kv.delete(pending, keys[0]);
    }

    const satellite = await queue.lease({ nodeId: 'satellite' });
    assert.equal(satellite?.id, publisher.id);
    await queue.markRunning(publisher.id, satellite.leaseToken, {
      branch: round,
    });
    const result = await queue.complete(publisher.id, satellite.leaseToken, {
      metadata: {
        pushed: true,
        commit: next,
        mergeSource: repositoryKey(project.source),
        mergeBranch: round,
        replacedCommit: sha,
      },
    });
    assert.equal(result.metadata.replacedCommit, undefined);
    const satelliteKeys = await kv.keys(pending);
    assert.equal(satelliteKeys.length, Number(related));
    if (related) {
      const row = await kv.get(pending, satelliteKeys[0]);
      assert.equal(row.branch, round);
      assert.equal(row.sha, sha);
    }
  });
}

for (const [filters, cancels] of /** @type {const} */ ([
  ['branches only', true],
  ['branches-ignore only', true],
  ['same-name tag only', false],
  ['branches and same-name tags', false],
  ['unfiltered push', false],
])) {
  it(`requires branch-only trigger evidence for ${filters}`, async () => {
    await using t = await createTestServices();
    const { api, calls, sweep } = await setup(t);
    const triggers = {
      'branches only': branchTrigger,
      'branches-ignore only': 'on: { push: { branches-ignore: [main] } }',
      'same-name tag only': `on: { push: { tags: ["${branch}"] } }`,
      'branches and same-name tags': `on: { push: { branches: ["${branch}"], tags: ["${branch}"] } }`,
      'unfiltered push': 'on: push',
    };
    api.set(`/contents/${run.path}`, {
      encoding: 'base64',
      content: Buffer.from(`${triggers[filters]}\n${workflowJobs}`).toString(
        'base64'
      ),
    });
    await sweep();
    assert.ok(calls.includes(`GET /contents/${run.path}?ref=${sha}`));
    assert.equal(calls.includes('POST /actions/runs/1/cancel'), cancels);
  });
}

for (const [label, qualifier, cancels] of /** @type {const} */ ([
  ['matching short branch', branch, true],
  ['matching refs/heads branch', `refs/heads/${branch}`, true],
  ['same-name refs/tags tag', `refs/tags/${branch}`, false],
  ['wrong branch main', 'main', false],
  ['empty qualifier', '', false],
])) {
  it(`validates a workflow path with ${label}`, async () => {
    await using t = await createTestServices();
    const { api, calls, sweep } = await setup(t);
    const qualified = { ...run, path: `${run.path}@${qualifier}` };
    api.set('/actions/runs', { total_count: 1, workflow_runs: [qualified] });
    api.set('/actions/runs/1', run);
    await sweep();
    assert.deepEqual(
      calls.filter(call => call.startsWith('GET /contents/')),
      cancels ? [`GET /contents/${run.path}?ref=${sha}`] : []
    );
    assert.equal(calls.includes('POST /actions/runs/1/cancel'), cancels);
  });
}

it('keeps the whole workflow on a protected job, scan, incomplete answer or race', async () => {
  await using t = await createTestServices();
  const { api, calls, project, sweep } = await setup(t);
  const { projects } = t.services;
  await projects.update(project.id, {
    providerOverrides: { mergeQueue: { requiredChecks: ['selected'] } },
  });
  api.set('/branches/main/protection/required_status_checks', {
    checks: [{ context: 'classic', app_id: null }],
  });
  api.set('/rules/branches/main', [
    {
      type: 'required_status_checks',
      parameters: { required_status_checks: [{ context: 'ruleset' }] },
    },
  ]);
  for (const name of ['classic', 'ruleset', 'selected', 'TruffleHog']) {
    api.set('/actions/runs/1/jobs', {
      total_count: 1,
      jobs: [{ ...task, name }],
    });
    await sweep();
  }
  assert.equal(
    calls.some(call => call.startsWith('GET /contents/')),
    false
  );
  await projects.update(project.id, {
    providerOverrides: { mergeQueue: { requiredChecks: [] } },
  });
  api.set('/branches/main/protection/required_status_checks', { checks: [] });
  api.set('/rules/branches/main', []);
  api.set('/actions/runs/1/jobs', { total_count: 2, jobs: [task] });
  await sweep();
  api.set('/actions/runs/1/jobs', { total_count: 1, jobs: [task] });
  api.set('/actions/runs/1', { ...run, status: 'in_progress' });
  await sweep();
  api.set('/actions/runs/1', run);
  api.set(`/commits/${sha}/branches-where-head`, [{ name: branch }]);
  await sweep();
  api.set(`/commits/${sha}/branches-where-head`, []);
  api.set(`/contents/${run.path}`, {
    encoding: 'base64',
    content: Buffer.from('uses: gitleaks/gitleaks-action').toString('base64'),
  });
  await sweep();
  assert.ok(calls.includes('GET /actions/runs/1'));
  assert.deepEqual(
    calls.filter(s => s.startsWith('POST')),
    []
  );
});

for (const [target, keeps] of /** @type {const} */ ([
  ['retained next lane', true],
  ['configured next lane', true],
  ['inactive next branch', false],
])) {
  it(`checks protection on the ${target}`, async () => {
    await using t = await createTestServices();
    const { api, calls, project, sweep } = await setup(t);
    const { kv, projects } = t.services;
    const changed = await projects.update(project.id, {
      defaultBranch: 'origin/next',
      providerOverrides: {
        mergeQueue: {
          enabled: true,
          baseBranches: target === 'configured next lane' ? ['next'] : [],
        },
      },
    });
    await kv.set(
      'merge.default-branch',
      defaultBranchKey(changed),
      'origin/next'
    );
    if (target === 'retained next lane') {
      await kv.set(QUEUE_NAMESPACE, laneKey(changed, 'next'), {
        project: project.id,
        base: 'next',
        entries: [],
      });
    }
    api.set('/branches/next/protection/required_status_checks', {
      checks: [{ context: 'unit', app_id: null }],
    });
    api.set('/rules/branches/next', []);
    api.set('/branches/origin%2Fnext/protection/required_status_checks', {
      checks: [],
    });
    api.set('/rules/branches/origin%2Fnext', []);
    await sweep();
    assert.equal(
      calls.includes('GET /branches/next/protection/required_status_checks'),
      keeps,
      calls.join('\n')
    );
    assert.equal(
      calls.includes('POST /actions/runs/1/cancel'),
      !keeps,
      calls.join('\n')
    );
  });
}

const firstJobs = '/actions/runs/1/jobs';
const firstFile = `/contents/${run.path}`;
const protection = '/branches/main/protection/required_status_checks';
for (const [
  label,
  workflowAccess,
  jobAccess,
  cancels,
] of /** @type {const} */ ([
  [
    'job statuses: write',
    'permissions: read-all',
    'permissions: { statuses: write }',
    false,
  ],
  ['workflow checks: write', 'permissions: { checks: write }', '', false],
  ['workflow write-all', 'permissions: write-all', '', false],
  [
    'job id-token: write',
    'permissions: read-all',
    'permissions: { id-token: write }',
    false,
  ],
  ['repository default permissions', '', '', false],
  [
    'job statuses: read overrides write-all',
    'permissions: write-all',
    'permissions: { statuses: read }',
    false,
  ],
])) {
  it(`checks independently published quality-gate with ${label}`, async () => {
    await using t = await createTestServices();
    const { api, calls, sweep } = await setup(t);
    api.set(protection, {
      checks: [{ context: 'quality-gate', app_id: null }],
    });
    api.set(firstFile, {
      encoding: 'base64',
      content: Buffer.from(`${branchTrigger}
${workflowAccess}
jobs:
  unit:
    runs-on: ubuntu-latest
    ${jobAccess}
    steps:
      - run: gh api "repos/$GITHUB_REPOSITORY/statuses/$GITHUB_SHA" -f context=quality-gate -f state=success
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
`).toString('base64'),
    });
    await sweep();
    assert.ok(calls.includes(`GET ${firstFile}?ref=${sha}`));
    assert.equal(calls.includes('POST /actions/runs/1/cancel'), cancels);
  });
}

for (const [runner, required] of /** @type {const} */ ([
  ['ubuntu-latest', true],
  ['self-hosted', true],
  ['self-hosted', false],
  ['[self-hosted, linux, x64]', true],
  ['{ group: private, labels: ubuntu-latest }', true],
  ['${{ matrix.runner }}', true],
  ['custom-linux', true],
])) {
  it(`checks external quality-gate publishing with runs-on: ${runner}, required=${required}`, async () => {
    await using t = await createTestServices();
    const { api, calls, sweep } = await setup(t);
    api.set(protection, {
      checks: required ? [{ context: 'quality-gate', app_id: null }] : [],
    });
    api.set(firstFile, {
      encoding: 'base64',
      content: Buffer.from(`${branchTrigger}
permissions: read-all
jobs:
  unit:
    runs-on: ${runner}
    steps:
      - run: ./ci/run-unit
`).toString('base64'),
    });
    await sweep();
    assert.ok(calls.includes(`GET ${firstFile}?ref=${sha}`));
    assert.equal(calls.includes('POST /actions/runs/1/cancel'), !required);
  });
}

for (const [source, evidence, kept, host, mapped] of /** @type {const} */ ([
  ['ssh://git@ssh.github.com:443/ACME/Demo.git', 'active candidate', true],
  ['https://github.com/acme/demo', 'configured check', true],
  ['https://www.github.com/acme/demo.git', 'release branch check', true],
  [
    'https://github.com./acme/demo.git',
    'active candidate on an unverified endpoint',
    true,
  ],
  ['https://www.github.com./acme/demo.git', 'unverified endpoint', true],
  ['https://github.com./acme/other.git', 'active candidate', false],
  ['https://github.com.:8443/acme/demo.git', 'active candidate', false],
  [
    'https://github.example.com.:8443/acme/demo.git',
    'unverified endpoint',
    true,
    'github.example.com:8443',
  ],
  ['https://other.invalid/acme/demo.git', 'active candidate', false],
  ['https://github.com/acme/other.git', 'configured check', false],
  [
    'ssh://git@github.example.com:2222/acme/demo.git',
    'active candidate',
    true,
    'github.example.com',
    true,
  ],
  [
    'ssh://git@github.example.com:2222/acme/demo.git',
    'empty lane',
    false,
    'github.example.com',
    true,
  ],
  [
    'ssh://git@github.example.com:2222/acme/demo.git',
    'unverified endpoint',
    true,
    'github.example.com',
    false,
  ],
  [
    'ssh://git@github.example.com:2222/acme/other.git',
    'active candidate',
    false,
    'github.example.com',
    true,
  ],
  [
    'ssh://git@github.example.com:2222/acme/demo.git',
    'mapped candidate on an unverified endpoint',
    true,
    'github.example.com:8443',
    true,
  ],
  [
    'ssh://git@github.example.com:2222/acme/demo.git',
    'unverified endpoint',
    true,
    'github.example.com:8443',
    false,
  ],
  [
    'ssh://git@github.example.com:2222/acme/other.git',
    'active candidate',
    false,
    'github.example.com:8443',
    true,
  ],
  [
    'ssh://git@github.example.com.:2222/acme/demo.git',
    'mapped candidate on an unverified endpoint',
    true,
    'github.example.com:8443',
    true,
  ],
  [
    'ssh://git@github.example.com.:2222/acme/demo.git',
    'unverified endpoint',
    true,
    'github.example.com:8443',
    false,
  ],
  [
    'ssh://git@github.example.com.:2222/acme/other.git',
    'active candidate',
    false,
    'github.example.com:8443',
    true,
  ],
])) {
  it(`checks repository-wide cancellation for ${source} with ${evidence} from https://${host ?? 'github.com'}/acme/demo.git`, async () => {
    await using t = await createTestServices();
    const { api, calls, warnings, sweep } = await setup(
      t,
      undefined,
      'token',
      host
    );
    const { kv, projects } = t.services;
    const second = await projects.create({
      name: 'release',
      sourceKind: 'git',
      source,
      defaultBranch: 'release',
      providerOverrides: {
        mergeQueue: {
          requiredChecks: evidence === 'configured check' ? ['unit'] : [],
        },
      },
    });
    if (mapped && host) {
      const account = await t.services.git.createAccount({
        label: 'release SSH',
        host,
        hostType: 'github',
        method: 'ssh',
        secret: 'fake-ssh-key',
      });
      await t.services.git.setMapping(second.id, { accountId: account.id });
    }
    api.set('/branches/release/protection/required_status_checks', {
      checks:
        evidence === 'release branch check'
          ? [{ context: 'unit', app_id: null }]
          : [],
    });
    api.set('/rules/branches/release', []);
    if (
      evidence === 'active candidate' ||
      evidence === 'active candidate on an unverified endpoint' ||
      evidence === 'mapped candidate on an unverified endpoint' ||
      evidence === 'empty lane'
    ) {
      await kv.set(QUEUE_NAMESPACE, laneKey(second, 'release'), {
        project: second.id,
        base: 'release',
        entries:
          evidence === 'empty lane'
            ? []
            : [{ state: 'waiting', head: next, candidate: sha }],
      });
    }
    await sweep();
    assert.deepEqual(warnings, []);
    assert.equal(
      calls.some(call => call.startsWith('GET /rules/branches/release?')),
      (kept && !evidence.includes('unverified endpoint')) ||
        evidence === 'empty lane',
      calls.join('\n')
    );
    assert.ok(
      calls.some(call => call.startsWith('GET /actions/runs?')),
      calls.join('\n')
    );
    assert.equal(calls.includes('POST /actions/runs/1/cancel'), !kept);
  });
}

for (const [expression, scan, cancels] of /** @type {const} */ ([
  ['github.token', '', true],
  ['secrets.GITHUB_TOKEN', '', true],
  ["secrets['GITHUB_TOKEN']", '', true],
  ["secrets[ 'GITHUB_TOKEN' ]", '', true],
  [
    "secrets['GITHUB_TOKEN']",
    '      - uses: gitleaks/gitleaks-action\n',
    false,
  ],
  ["secrets['OTHER_TOKEN']", '', false],
  ['secrets[env.TOKEN_NAME]', '', false],
  ['secrets.GITHUB_TOKEN', '      - uses: gitleaks/gitleaks-action\n', false],
  ['secrets.OTHER_TOKEN', '', false],
])) {
  const label = scan
    ? `${expression} with gitleaks/gitleaks-action`
    : expression;
  it(`checks queued workflow cancellation with ${label}`, async () => {
    await using t = await createTestServices();
    const { api, calls, sweep } = await setup(t);
    const workflow = `${branchTrigger}
permissions: read-all
jobs:
  unit:
    runs-on: ubuntu-latest
    steps:
      - run: gh repo view
        env:
          GH_TOKEN: \${{ ${expression} }}
${scan}`;
    api.set(firstFile, {
      encoding: 'base64',
      content: Buffer.from(workflow).toString('base64'),
    });
    await sweep();
    assert.ok(calls.includes(`GET ${firstFile}?ref=${sha}`));
    assert.deepEqual(
      calls.filter(call => call.startsWith('POST')),
      cancels ? ['POST /actions/runs/1/cancel'] : []
    );
  });
}

for (const [label, path, reply, continues] of /** @type {const} */ ([
  ['run metadata missing', '/actions/runs', null, true],
  ['zero jobs', firstJobs, { total_count: 0, jobs: [] }, true],
  ['incomplete jobs page', firstJobs, { total_count: 2, jobs: [task] }, true],
  ['malformed job', firstJobs, { total_count: 1, jobs: [{}] }, true],
  ['missing workflow bytes', firstFile, {}, true],
  ['invalid base64', firstFile, { encoding: 'base64', content: '!' }, true],
  [
    'duplicate workflow YAML keys',
    firstFile,
    {
      encoding: 'base64',
      content: Buffer.from(
        `${branchTrigger}\n${branchTrigger}\n${workflowJobs}`
      ).toString('base64'),
    },
    true,
  ],
  [
    'workflow YAML alias',
    firstFile,
    {
      encoding: 'base64',
      content: Buffer.from('on: *missing').toString('base64'),
    },
    true,
  ],
  [
    'a job that deploys',
    firstFile,
    {
      encoding: 'base64',
      content: Buffer.from(
        `${branchTrigger}\n${workflowJobs}\n    environment: production`
      ).toString('base64'),
    },
    true,
  ],
  ['run detail missing', '/actions/runs/1', {}, true],
  ['missing protection evidence', protection, {}, false],
  ['lost access', firstJobs, Response.json({}, { status: 401 }), false],
  ['host throttling', firstJobs, Response.json({}, { status: 429 }), false],
])) {
  it(`isolates run evidence failures from receipt failures for ${label}`, async () => {
    await using t = await createTestServices();
    const { api, calls, sweep, warnings } = await setup(t);
    const second = { ...run, id: 2, path: '.github/workflows/other.yml' };
    api.set('/actions/runs', {
      total_count: 2,
      workflow_runs: [path === '/actions/runs' ? { id: 1 } : run, second],
    });
    api.set('/actions/runs/2', second);
    api.set('/actions/runs/2/jobs', {
      total_count: 1,
      jobs: [{ ...task, run_id: 2 }],
    });
    api.set(`/contents/${second.path}`, api.get(firstFile));
    api.set('/actions/runs/2/cancel', new Response(null, { status: 202 }));
    if (path !== '/actions/runs') {
      api.set(path, reply);
    }
    await sweep();
    assert.deepEqual(
      calls.filter(call => call.startsWith('POST')),
      continues ? ['POST /actions/runs/2/cancel'] : []
    );
    assert.equal(warnings.length, continues ? 0 : 1);
  });
}

const mint = '/app/installations/7/access_tokens';
const lookup = '/installation';
const cancelRun = '/actions/runs/1/cancel';
const grantRefusal =
  'The permissions requested are not granted to this installation';

for (const [targetActions, otherActions] of /** @type {const} */ ([
  ['write', 'read'],
  ['read', 'write'],
])) {
  it(`toggles App CI write with target Actions ${targetActions} and other Actions ${otherActions}`, async () => {
    await using t = await createTestServices();
    const privateKey = appKey();
    const { ctx, api, calls, sweep, warnings } = await setup(t, privateKey);
    const grants = {
      contents: 'read',
      checks: 'read',
      statuses: 'read',
      administration: 'read',
    };
    api.set('/app', { slug: 'example' });
    api.set('/app/installations', [
      { id: 7, permissions: { ...grants, actions: targetActions } },
      { id: 8, permissions: { ...grants, actions: otherActions } },
    ]);
    const initial = await inspectApp(
      ctx.host,
      { kind: 'github', baseUrl: 'https://github.com' },
      { appId: '123', privateKey, selected: { ci: 'read', code: 'read' } }
    );
    const account = await t.services.git.updateAccount(
      'ci',
      {},
      {
        state: initial,
        revision: 0,
      }
    );
    assert.deepEqual(initial.needs, {});
    await assert.rejects(
      replacePat(ctx, account, { ci: 'write' }, privateKey),
      /replacement credential could not verify every requested permission/
    );
    const saved = await setCiWrite(ctx, account, true);
    assert.deepEqual(saved.connection, {
      ...initial,
      ciBeforeWrite: 'read',
      selection: { ci: 'write', code: 'read' },
    });
    assert.equal(saved.secretRef, account.secretRef);
    const storedKey = await accountSecret(t.services, saved);
    assert.ok(storedKey === privateKey);

    api.set(lookup, {
      id: 7,
      permissions: { ...grants, actions: targetActions },
    });
    api.set(
      mint,
      targetActions === 'write'
        ? Response.json({ token: 'fake-installation' }, { status: 201 })
        : Response.json({ message: grantRefusal }, { status: 422 })
    );
    const fetch = ctx.host.fetch;
    ctx.host.fetch = async (url, init) => {
      const { pathname } = new URL(url);
      if (pathname === mint) {
        assert.deepEqual(JSON.parse(String(init?.body)), {
          repositories: ['demo'],
          permissions: {
            actions: 'write',
            contents: 'read',
            administration: 'read',
          },
        });
      }
      if (pathname.endsWith(cancelRun)) {
        assert.equal(
          new Headers(init?.headers).get('authorization'),
          'Bearer fake-installation'
        );
      }
      return fetch(url, init);
    };
    await sweep();
    assert.deepEqual(
      calls.filter(call => call.startsWith('POST')),
      targetActions === 'write'
        ? [`POST ${mint}`, `POST ${cancelRun}`]
        : [`POST ${mint}`]
    );
    assert.equal(warnings.length, targetActions === 'write' ? 0 : 1);
    const verified = await verifyConnection(ctx, saved);
    assert.equal(verified.connection?.needs.ci, 'write');
    const disabled = await setCiWrite(ctx, verified, false);
    assert.equal(disabled.connection?.selection.ci, 'read');
    assert.equal(disabled.connection?.needs.ci, undefined);
    assert.equal(disabled.secretRef, account.secretRef);
    const disabledKey = await accountSecret(t.services, disabled);
    assert.ok(disabledKey === privateKey);
    calls.length = 0;
    await sweep();
    assert.deepEqual(calls, []);

    const replacementKey = appKey();
    await assert.rejects(
      replacePat(ctx, disabled, { ci: 'read', code: 'write' }, replacementKey),
      /replacement credential could not verify every requested permission/
    );
    const rotated = await replacePat(
      ctx,
      disabled,
      { ci: 'read' },
      replacementKey
    );
    assert.equal(rotated.connection?.selection.ci, 'read');
    const rotatedKey = await accountSecret(t.services, rotated);
    assert.ok(rotatedKey === replacementKey);
  });
}
for (const [auth, method] of /** @type {const} */ ([
  ['fine-grained', 'token'],
  ['classic', 'token'],
  ['device', 'oauth'],
])) {
  it(`disables cancellation for a managed GitHub ${auth} connection`, async () => {
    await using t = await createTestServices();
    const { ctx, calls, sweep } = await setup(t, undefined, method);
    const account = await t.services.git.updateAccount(
      'ci',
      {},
      {
        revision: 0,
        state: {
          auth,
          baseUrl: 'https://github.com',
          selection: { code: 'write', ci: 'write' },
          needs: { ci: 'write' },
          requestedAt: 1,
          inspection: {
            login: 'example',
            verifiedAt: 0,
            expiresAt: null,
            organizations: null,
            repositories: null,
            scopes: null,
            grants: [],
          },
        },
      }
    );
    const disabled = await setCiWrite(ctx, account, false);
    assert.deepEqual(disabled.connection?.selection, {
      code: 'write',
      ci: 'read',
    });
    assert.deepEqual(disabled.connection?.needs, {});
    assert.equal(disabled.secretRef, account.secretRef);
    await assert.rejects(
      setCiWrite(ctx, disabled, true),
      /requires a managed GitHub App/
    );
    await sweep();
    assert.deepEqual(calls, []);
  });
}

for (const ci of /** @type {const} */ ([undefined, 'read'])) {
  it(`rotates a GitHub App key after CI opt-out with prior CI ${ci ?? 'unset'}`, async () => {
    await using t = await createTestServices();
    const privateKey = appKey();
    const { ctx, api } = await setup(t, privateKey);
    const selected = /** @type {const} */ ({
      code: 'write',
      ...(ci ? { ci } : {}),
    });
    api.set('/app', { slug: 'example' });
    api.set('/app/installations', [
      {
        id: 7,
        permissions: {
          contents: 'write',
          ...(ci
            ? {
                actions: 'read',
                checks: 'read',
                statuses: 'read',
                administration: 'read',
              }
            : {}),
        },
      },
    ]);
    const initial = await inspectApp(
      ctx.host,
      { kind: 'github', baseUrl: 'https://github.com' },
      { appId: '123', privateKey, selected }
    );
    const account = await t.services.git.updateAccount(
      'ci',
      {},
      {
        state: initial,
        revision: 0,
      }
    );
    const replacementKey = appKey();
    const before = await replacePat(ctx, account, {}, replacementKey);
    const enabled = await setCiWrite(ctx, before, true);
    const verified = await verifyConnection(ctx, enabled);
    const disabled = await setCiWrite(ctx, verified, false);
    const rotated = await replacePat(ctx, disabled, {}, privateKey);
    assert.deepEqual(rotated.connection?.selection, selected);
  });
}

for (const [
  label,
  path,
  status,
  message,
  denied,
  retryAfter,
] of /** @type {const} */ ([
  [
    'explicit cancellation HTTP 403',
    cancelRun,
    403,
    'Resource not accessible by integration',
    true,
    null,
  ],
  ['explicit mint HTTP 422', mint, 422, grantRefusal, true, null],
  [
    'explicit mint HTTP 422 with a period',
    mint,
    422,
    `${grantRefusal}.`,
    true,
    null,
  ],
  ['ambiguous mint HTTP 401', mint, 401, 'Try again later', false, null],
  ['ambiguous mint HTTP 403', mint, 403, 'Try again later', false, null],
  ['ambiguous mint HTTP 422', mint, 422, 'Try again later', false, null],
  ['throttled mint HTTP 422', mint, 422, `${grantRefusal}.`, false, '60'],
  [
    'grant message from lookup HTTP 422',
    lookup,
    422,
    `${grantRefusal}.`,
    false,
    null,
  ],
  [
    'grant message outside mint HTTP 422',
    cancelRun,
    422,
    grantRefusal,
    false,
    null,
  ],
])) {
  it(`classifies cancellation permission failures for ${label}`, async () => {
    await using t = await createTestServices();
    const { api, calls, sweep, warnings } = await setup(
      t,
      path === cancelRun ? undefined : appKey()
    );
    const minted = Response.json(
      { token: 'fake-installation' },
      { status: 201 }
    );
    api.set(lookup, { id: 7 });
    api.set(mint, minted);
    api.set(
      path,
      Response.json(
        { message },
        {
          status,
          headers: retryAfter ? { 'retry-after': retryAfter } : undefined,
        }
      )
    );
    await sweep();
    const count = calls.length;
    const request = `${path === lookup ? 'GET' : 'POST'} ${path}`;
    assert.equal(calls.at(-1), request);
    assert.equal(warnings.length, 1);
    assert.doesNotMatch(JSON.stringify(warnings), /fake-account/);
    assert.equal(/Actions write/.test(JSON.stringify(warnings)), denied);
    api.set(lookup, { id: 7 });
    api.set(mint, minted);
    api.set(cancelRun, new Response(null, { status: 202 }));
    const laterRun = { ...run, head_sha: next };
    api.set('/actions/runs', { total_count: 1, workflow_runs: [laterRun] });
    api.set('/actions/runs/1', laterRun);
    api.set('/actions/runs/1/jobs', {
      total_count: 1,
      jobs: [{ ...task, head_sha: next }],
    });
    api.set(`/commits/${next}/branches-where-head`, []);
    if (retryAfter) {
      t.clock.advance(60_000);
    }
    await sweep(next);
    assert.equal(warnings.length, 1);
    if (denied) {
      assert.equal(calls.length, count);
    } else {
      assert.equal(calls.filter(call => call === request).length, 2);
      assert.equal(calls.at(-1), `POST ${cancelRun}`);
    }
  });
}

for (const [
  operation,
  endpoint,
  status,
  message,
  headers,
] of /** @type {const} */ ([
  ['cancel', mint, 429, '', { 'retry-after': '60' }],
  ['cancel', mint, 422, `${grantRefusal}.`, { 'retry-after': '60' }],
  [
    'cleanup',
    lookup,
    403,
    'You have exceeded a secondary rate limit.',
    undefined,
  ],
  ['observe', mint, 429, '', { 'retry-after': '60' }],
])) {
  it(`shares credential cooldown for ${operation} ${endpoint} HTTP ${status}`, async () => {
    await using t = await createTestServices();
    const { ctx, project, api, calls, sweep } = await setup(t, appKey());
    const minted = Response.json(
      { token: 'fake-installation' },
      { status: 201 }
    );
    api.set(lookup, { id: 7 });
    api.set(mint, minted);
    api.set(endpoint, Response.json({ message }, { status, headers }));
    if (operation === 'cancel') {
      await sweep();
    } else {
      const request =
        operation === 'observe'
          ? connect(ctx, project)
          : githubRepository(ctx, project, operation);
      await assert.rejects(request, Limited);
    }
    const request = endpoint === mint ? `POST ${mint}` : `GET ${lookup}`;
    assert.equal(calls.at(-1), request);
    const count = calls.length;
    api.set(lookup, { id: 7 });
    api.set(mint, minted);
    t.clock.advance(59_999);
    await sweep(next);
    await assert.rejects(connect(ctx, project), Limited);
    await assert.rejects(githubRepository(ctx, project, 'cleanup'), Limited);
    assert.equal(calls.length, count);
    t.clock.advance(1);
    await sweep();
    assert.equal(calls.filter(call => call === request).length, 2);
    assert.equal(calls.at(-1), `POST ${cancelRun}`);
  });
}

it('keeps CI write specific to GitHub Actions', () => {
  assert.deepEqual(permissions('github', 'app', 'ci', 'write'), [
    'actions=write',
    'contents=read',
    'checks=read',
    'statuses=read',
    'administration=read',
  ]);
  assert.deepEqual(permissions('gitlab', 'pat', 'ci', 'write'), []);
});

for (const scenario of /** @type {const} */ ([
  'assigned branch and repository',
  'different branch',
  'different repository',
  'stale lease',
])) {
  it(`checks the satellite receipt for ${scenario}`, async () => {
    await using t = await createTestServices();
    const { project } = await setup(t);
    const { queue, kv } = t.services;
    const created = await queue.enqueue(
      { project: project.id, title: 'Build', prompt: 'Build', mode: 'rw' },
      { by: 'test' }
    );
    const lease = await queue.lease({ nodeId: 'satellite' });
    assert.ok(lease);
    const assigned = `vespiary/${created.id}`;
    await queue.markRunning(created.id, lease.leaseToken, { branch: assigned });
    const input = {
      metadata: {
        pushed: true,
        commit: next,
        mergeSource: repositoryKey(
          scenario === 'different repository'
            ? 'https://github.com/acme/other'
            : project.source
        ),
        mergeBranch: scenario === 'different branch' ? branch : assigned,
        replacedCommit: sha,
      },
    };
    if (scenario === 'stale lease') {
      await assert.rejects(
        queue.complete(created.id, 'stale-lease-token', input),
        /is not leased with this token/
      );
    } else {
      const result = await queue.complete(created.id, lease.leaseToken, input);
      assert.equal(result.metadata.replacedCommit, undefined);
    }
    const valid = scenario === 'assigned branch and repository';
    const keys = await kv.keys(pending);
    assert.equal(keys.length, Number(valid));
    if (valid) {
      const row = await kv.get(pending, keys[0]);
      assert.equal(row.branch, assigned);
      assert.equal(row.sha, sha);
    }
  });
}

it('does not mistake transient failures or leader changes for a denial', async () => {
  await using t = await createTestServices();
  const { ctx, api, calls, sweep } = await setup(t);
  ctx.isLeader = () => false;
  await sweep();
  assert.equal(calls.length, 0);
  ctx.isLeader = () => true;
  api.set('/actions/runs', new Response(null, { status: 503 }));
  await cancelReplaced(ctx);
  api.set('/actions/runs', { total_count: 1, workflow_runs: [run] });
  await sweep();
  assert.equal(calls.at(-1), 'POST /actions/runs/1/cancel');
});

for (const [auth, selection, targetGrant, cancels] of /** @type {const} */ ([
  ['fine-grained', 'read', null, false],
  ['fine-grained', 'write', null, false],
  ['app', 'read', 'write', false],
  ['app', 'write', 'read', false],
  ['app', 'write', 'write', true],
])) {
  it(`checks cancellation opt-in and target grant for ${auth} CI ${selection} with target Actions ${targetGrant}`, async () => {
    await using t = await createTestServices();
    const { ctx, api, calls, sweep, warnings } = await setup(
      t,
      auth === 'app' ? appKey() : undefined
    );
    await t.services.git.updateAccount(
      'ci',
      {},
      {
        revision: 0,
        state: {
          baseUrl: 'https://github.com',
          auth,
          selection: { ci: selection },
          needs: {},
          requestedAt: null,
          inspection: {
            login: 'example',
            scopes: null,
            verifiedAt: 0,
            expiresAt: null,
            repositories: null,
            organizations: null,
            grants: [
              {
                capability: 'ci',
                access: 'write',
                status: 'missing',
                source: auth === 'app' ? 'reported' : 'probe',
              },
            ],
          },
        },
      }
    );
    api.set(lookup, { id: 7, permissions: { actions: targetGrant } });
    api.set(
      mint,
      targetGrant === 'write'
        ? Response.json({ token: 'fake-installation' }, { status: 201 })
        : Response.json({ message: `${grantRefusal}.` }, { status: 422 })
    );
    const fetch = ctx.host.fetch;
    ctx.host.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === mint) {
        assert.deepEqual(JSON.parse(String(init?.body)), {
          repositories: ['demo'],
          permissions: {
            contents: 'read',
            administration: 'read',
            actions: 'write',
          },
        });
      }
      if (path.endsWith(cancelRun)) {
        assert.equal(
          new Headers(init?.headers).get('authorization'),
          'Bearer fake-installation'
        );
      }
      return fetch(url, init);
    };
    await sweep();
    if (cancels) {
      assert.equal(calls.at(-1), `POST ${cancelRun}`);
      assert.deepEqual(warnings, []);
    } else {
      await sweep(next);
      assert.deepEqual(
        calls,
        auth === 'app' && selection === 'write'
          ? [`GET ${lookup}`, `POST ${mint}`]
          : []
      );
      assert.equal(warnings.length, 1);
      assert.match(JSON.stringify(warnings), /Actions write/);
    }
  });
}

it('keeps a commit that a live merge queue still needs', async () => {
  await using t = await createTestServices();
  const { project, calls, sweep } = await setup(t);
  await t.services.kv.set('merge.queue', 'lane', {
    project: project.id,
    entries: [{ state: 'checking', candidate: sha }],
  });
  await sweep();
  assert.equal(
    calls.some(s => s.startsWith('POST')),
    false
  );
});

it('samples the repository backlog at most once a minute with read access', async () => {
  await using t = await createTestServices();
  const { ctx, project, calls, api } = await setup(t);
  /** @type {Lane} */
  const lane = {
    project: project.id,
    key: 'k',
    base: 'main',
    terms: '',
    name: 'test',
    paused: false,
    entries: [
      {
        id: job,
        state: 'checking',
        candidate: sha,
        head: sha,
        review: 'r',
        reviewedAt: 0,
        priority: 0,
        depends: [],
      },
    ],
    waitingCheck: {
      entry: job,
      candidate: sha,
      state: 'queued',
      name: 'build',
      since: t.clock.now(),
    },
  };
  await updateBacklog(ctx, project, lane, { host: ctx.host });
  assert.equal(lane.waitingCheck?.backlog, 1);
  const previous = structuredClone(lane.waitingCheck);
  await updateBacklog(ctx, project, lane, { previous, host: ctx.host });
  const read = 'undefined /actions/runs?status=queued&per_page=1';
  assert.deepEqual(calls, [read]);
  t.clock.advance(60_000);
  api.set('/actions/runs', { total_count: -1 });
  await updateBacklog(ctx, project, lane, { previous, host: ctx.host });
  assert.equal(lane.waitingCheck?.backlog, undefined);
  assert.deepEqual(calls, [read, read]);
});

it('cancels a running push with finished, running and queued jobs', async () => {
  await using t = await createTestServices();
  const { api, calls, sweep } = await setup(t);
  const running = { ...run, status: 'in_progress' };
  api.set('/actions/runs', { total_count: 1, workflow_runs: [running] });
  api.set('/actions/runs/1', running);
  api.set(firstJobs, {
    total_count: 3,
    jobs: [
      task,
      { ...task, id: 8, status: 'completed' },
      { ...task, id: 9, status: 'in_progress' },
    ],
  });
  await sweep();
  assert.equal(calls.at(-1), 'POST /actions/runs/1/cancel');
});

it('retries a throttled receipt after the shared cooldown without another push', async () => {
  await using t = await createTestServices();
  const { api, calls, ctx, sweep } = await setup(t);
  api.set(
    firstJobs,
    Response.json({}, { status: 429, headers: { 'retry-after': '60' } })
  );
  await sweep();
  const before = calls.length;
  await cancelReplaced(ctx);
  assert.equal(calls.length, before);
  api.set(firstJobs, { total_count: 1, jobs: [task] });
  t.clock.advance(60_000);
  await cancelReplaced(ctx);
  assert.equal(calls.at(-1), 'POST /actions/runs/1/cancel');
});

for (const { preferRetry, dueRetry, readLimit } of [
  { preferRetry: false, dueRetry: true, readLimit: 2 },
  { preferRetry: true, dueRetry: false, readLimit: 4 },
  { preferRetry: true, dueRetry: true, readLimit: 4 },
]) {
  it(`batches receipt reads with 1000 fresh pushes, preferRetry=${preferRetry}, dueRetry=${dueRetry}`, async test => {
    await using t = await createTestServices();
    const { kv } = t.services;
    const now = t.clock.now();
    const fresh = { project: 'demo', repository: 'repo', branch, sha };
    const due = { ...fresh, retryAt: now };
    await kv.transaction(async () => {
      await kv.set(pending, '0000', { ...fresh, retryAt: now + 1 });
      for (let i = 1; i <= 1000; i++) {
        await kv.set(pending, String(i).padStart(4, '0'), fresh);
      }
      if (dueRetry) {
        await kv.set(pending, '1001', due);
      }
    });

    const get = test.mock.method(t.store, 'get');
    const all = test.mock.method(t.store, 'all');
    const receipt = await nextReceipt(kv, now, preferRetry);

    assert.deepEqual(
      receipt,
      preferRetry && dueRetry
        ? { key: '1001', raw: due }
        : { key: '0001', raw: fresh }
    );
    assert.ok(get.mock.callCount() + all.mock.callCount() <= readLimit);
  });
}

for (const freshPerTick of [1, 3]) {
  it(`retries a due receipt with ${freshPerTick} fresh pushes per worker tick`, async () => {
    await using t = await createTestServices();
    const { api, calls, ctx, project, sweep } = await setup(t);
    api.set(
      firstJobs,
      Response.json({}, { status: 429, headers: { 'retry-after': '60' } })
    );
    await sweep();
    api.set(firstJobs, { total_count: 1, jobs: [task] });
    const tick = cancellationWorker(ctx);
    const before = calls.length;
    for (let i = 0; i < 2; i++) {
      t.clock.advance(60_000);
      for (let j = 0; j < freshPerTick; j++) {
        const commit = (i * freshPerTick + j + 1)
          .toString(16)
          .padStart(40, '0');
        await replaced(t.services.kv, project, branch, commit);
      }
      await tick();
    }
    const work = calls.slice(before);
    assert.ok(work.includes('POST /actions/runs/1/cancel'));
    assert.ok(work.some(call => call.includes('&head_sha=000')));
  });
}

/** @param {TestServices} t - Temporary primary
 * @param {Project} project - Publication destination
 * @param {string} commit - Published commit
 * @returns {Promise<string>} Integration branch */
async function integrationPush(t, project, commit) {
  const { queue } = t.services;
  const owner = await queue.enqueue(
    { project: project.id, title: 'Integrate', prompt: 'Build', mode: 'rw' },
    { by: 'merge-queue' }
  );
  const lease = await queue.lease({ nodeId: 'primary' });
  assert.ok(lease);
  const published = `vespiary/${owner.id}`;
  await queue.markRunning(owner.id, lease.leaseToken, { branch: published });
  await queue.complete(owner.id, lease.leaseToken, {
    metadata: {
      pushed: true,
      commit,
      mergeSource: repositoryKey(project.source),
      mergeBranch: published,
    },
  });
  return published;
}

for (const status of ['queued', 'in_progress']) {
  it(`recovers the ${status} integration push only with matching publication evidence`, async () => {
    await using t = await createTestServices();
    const { api, ctx, calls, project } = await setup(t);
    const { projects, kv } = t.services;
    await projects.update(project.id, { pushBranches: true });
    const published = await integrationPush(t, project, sha);
    const item = { ...run, head_branch: published, status };
    api.set('/actions/runs', {
      total_count: 3,
      workflow_runs: [
        { ...run, status, id: 2 },
        { ...item, id: 3, head_sha: next },
        item,
      ],
    });
    api.set('/actions/runs/1', item);
    const tick = cancellationWorker(ctx);
    await tick();
    if (status === 'in_progress') {
      t.clock.advance(5000);
      await tick();
    }
    const keys = await kv.keys(pending);
    assert.equal(keys.length, 1);
    assert.ok(
      calls.includes(
        `GET /actions/runs?event=push&status=${status}&per_page=100&page=1`
      )
    );
    t.clock.advance(10_000);
    await tick();
    assert.equal(calls.at(-1), 'POST /actions/runs/1/cancel');
    const before = calls.length;
    await tick();
    assert.equal(calls.length, before);
  });
}

for (const status of ['queued', 'in_progress']) {
  it(`recovers displaced ${status} pushes at positions 1 and 101 in one scan`, async () => {
    await using t = await createTestServices();
    const { api, ctx, calls, project } = await setup(t);
    await t.services.projects.update(project.id, { pushBranches: true });
    const firstBranch = await integrationPush(t, project, sha);
    const lastBranch = await integrationPush(t, project, next);
    const first = { ...run, head_branch: firstBranch, status };
    const last = {
      ...run,
      id: 101,
      head_branch: lastBranch,
      head_sha: next,
      status,
    };
    let active = [
      first,
      ...Array.from({ length: 99 }, (_, i) => ({
        ...run,
        id: i + 2,
        head_branch: 'main',
        status,
      })),
      last,
    ];
    for (const item of [first, last]) {
      api.set(`/actions/runs/${item.id}`, item);
      api.set(`/actions/runs/${item.id}/jobs`, {
        total_count: 1,
        jobs: [{ ...task, run_id: item.id, head_sha: item.head_sha }],
      });
      api.set(`/commits/${item.head_sha}/branches-where-head`, []);
      api.set(
        `/actions/runs/${item.id}/cancel`,
        new Response(null, { status: 202 })
      );
    }
    const fetch = ctx.host.fetch;
    ctx.host.fetch = async (url, init) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith('/actions/runs')) {
        const commit = searchParams.get('head_sha');
        const items = commit
          ? active.filter(
              item =>
                item.head_sha === commit &&
                item.head_branch === searchParams.get('branch')
            )
          : active.filter(item => item.status === searchParams.get('status'));
        const offset = (Number(searchParams.get('page')) - 1) * 100;
        api.set('/actions/runs', {
          total_count: items.length,
          workflow_runs: items.slice(offset, offset + 100),
        });
      }
      if (init?.method === 'POST' && pathname.endsWith('/cancel')) {
        active = active.filter(
          item => !pathname.endsWith(`/runs/${item.id}/cancel`)
        );
      }
      return fetch(url, init);
    };
    const tick = cancellationWorker(ctx);
    for (let i = 0; i < 6; i++) {
      await tick();
      t.clock.advance(30_000);
    }
    assert.deepEqual(calls.filter(call => call.startsWith('POST')).toSorted(), [
      'POST /actions/runs/1/cancel',
      'POST /actions/runs/101/cancel',
    ]);
  });
}

it('pages past unrelated pushes and checks running workflows before resting', async () => {
  await using t = await createTestServices();
  const { api, ctx, calls, project } = await setup(t);
  await t.services.projects.update(project.id, { pushBranches: true });
  const tick = cancellationWorker(ctx);
  api.set('/actions/runs', {
    total_count: 101,
    workflow_runs: Array.from({ length: 100 }, (_, i) => ({
      ...run,
      id: i + 1,
      head_branch: 'main',
    })),
  });
  await tick();
  api.set('/actions/runs', {
    total_count: 101,
    workflow_runs: [{ ...run, id: 101, head_branch: 'main' }],
  });
  t.clock.advance(5000);
  await tick();
  api.set('/actions/runs', { total_count: 0, workflow_runs: [] });
  t.clock.advance(5000);
  await tick();
  t.clock.advance(5000);
  await tick();
  assert.deepEqual(calls, [
    'GET /actions/runs?event=push&status=queued&per_page=100&page=1',
    'GET /actions/runs?event=push&status=queued&per_page=100&page=2',
    'GET /actions/runs?event=push&status=in_progress&per_page=100&page=1',
  ]);
});

it('keeps a running push if another branch takes the SHA during inspection', async () => {
  await using t = await createTestServices();
  const { ctx, api, calls, sweep } = await setup(t);
  const running = { ...run, status: 'in_progress' };
  api.set('/actions/runs', { total_count: 1, workflow_runs: [running] });
  api.set('/actions/runs/1', running);
  const fetch = ctx.host.fetch;
  ctx.host.fetch = async (url, init) => {
    if (url.endsWith('/actions/runs/1')) {
      api.set(`/commits/${sha}/branches-where-head`, [{ name: 'release' }]);
    }
    return fetch(url, init);
  };
  await sweep();
  assert.equal(
    calls.filter(call => call.endsWith('/branches-where-head')).length,
    2
  );
  assert.ok(!calls.includes('POST /actions/runs/1/cancel'));
});
