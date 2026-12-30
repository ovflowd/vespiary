import assert from 'node:assert/strict';
import { it } from 'node:test';

import { observeUpdate } from '#executor/publication-branch.mjs';
import { permissions } from '#src/githosts/catalogue.mjs';
import { createTestServices } from '#test/services.mjs';

import { watchPush } from '../branches/ownership.mjs';
import { cancelReplaced } from '../ci/cancel.mjs';
import { pending, replaced, repositoryKey } from '../ci/replaced.mjs';
import { hostDeps } from '../host-deps.mjs';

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

/** @param {TestServices} t - Temporary primary
 * @returns {Promise<{ctx:Parameters<typeof cancelReplaced>[0],project:Project, api: Map<string,unknown>,calls:string[],warnings:unknown[], sweep:()=>Promise<void>}>} Controlled GitHub */
async function setup(t) {
  const { services } = t;
  await services.git.createAccount({
    label: 'ci',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    secret: 'fake-account',
    isDefault: true,
  });
  const project = await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://github.com/acme/demo.git',
    defaultBranch: 'main',
    providerOverrides: { mergeQueue: { requiredChecks: ['selected'] } },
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
  api.set('/branches/main/protection/required_status_checks', {
    checks: [{ context: 'classic', app_id: null }],
  });
  api.set('/rules/branches/main', [
    {
      type: 'required_status_checks',
      parameters: { required_status_checks: [{ context: 'ruleset' }] },
    },
  ]);
  api.set(`/commits/${sha}/branches-where-head`, []);
  api.set(`/contents/${run.path}`, {
    encoding: 'base64',
    content: Buffer.from('jobs:\n  unit:\n    runs-on: linux').toString(
      'base64'
    ),
  });
  api.set('/actions/runs/1/cancel', new Response(null, { status: 202 }));
  /** @type {FetchLike} */
  const fetch = async (url, init) => {
    const path = url.slice('https://api.github.com/repos/acme/demo'.length);
    calls.push(`${init?.method} ${path}`);
    const data = api.get(path.split('?')[0]);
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
  /** Record a deletion and process the receipt. */
  async function sweep() {
    await replaced(services.kv, project, branch, sha);
    await cancelReplaced(ctx);
  }
  return { ctx, project, api, calls, warnings, sweep };
}

it('records only a confirmed update and cancels only its still queued push', async () => {
  await using t = await createTestServices();
  const { project, ctx, api, calls, warnings } = await setup(t);
  const observe = watchPush(t.services, project.id, job, {
    pushProject: project,
    transport: null,
    identity: null,
    signing: null,
    notes: [],
    tools: null,
  });
  const ref = `refs/heads/${branch}`;
  const target = /** @type {PublicationTarget} */ ({
    observe,
    ref,
    commit: next,
    destination: { branch },
  });
  await observeUpdate(target, `=\tHEAD:${ref}`, sha);
  await replaced(t.services.kv, project, 'feature', sha);
  await cancelReplaced(ctx);
  assert.equal(calls.length, 0);
  await observeUpdate(target, ` \tHEAD:${ref}\tfast forward`, sha);
  const others = [
    { head_branch: 'main' },
    { head_sha: next },
    { status: 'in_progress' },
    { status: 'completed' },
    { event: 'workflow_dispatch' },
    { event: 'pull_request' },
    { run_attempt: 2 },
    { name: 'Secret scan' },
    { path: '.github/workflows/gitleaks.yml' },
    { head_repository: { full_name: 'fork/demo' } },
    { name: 'selected' },
  ];
  api.set('/actions/runs', {
    total_count: others.length + 1,
    workflow_runs: [
      ...others.map((fields, i) => ({ ...run, ...fields, id: i + 2 })),
      run,
    ],
  });
  await cancelReplaced(ctx);
  assert.equal(
    calls[0],
    `GET /actions/runs?branch=${encodeURIComponent(branch)}&head_sha=${sha}&status=queued&event=push&per_page=100&page=1`
  );
  assert.deepEqual(
    calls.filter(s => s.startsWith('POST')),
    ['POST /actions/runs/1/cancel']
  );
  assert.deepEqual(warnings, []);
  const remaining = await t.services.kv.keys(pending);
  assert.deepEqual(remaining, []);
});

it('keeps the whole workflow on a protected job, scan, incomplete answer or race', async () => {
  await using t = await createTestServices();
  const { api, calls, sweep } = await setup(t);
  for (const name of ['classic', 'ruleset', 'selected', 'TruffleHog']) {
    api.set('/actions/runs/1/jobs', {
      total_count: 1,
      jobs: [{ ...task, name }],
    });
    await sweep();
  }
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

it('reports a denial once and does not ask again for the same account', async () => {
  await using t = await createTestServices();
  const { api, calls, sweep, warnings } = await setup(t);
  api.set(
    '/actions/runs/1/cancel',
    Response.json({ message: 'fake-account' }, { status: 403 })
  );
  await sweep();
  const count = calls.length;
  assert.equal(calls.at(-1), 'POST /actions/runs/1/cancel');
  await sweep();
  assert.equal(calls.length, count);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(JSON.stringify(warnings), /fake-account/);
  assert.match(JSON.stringify(warnings), /Actions write/);
});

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

it('accepts a satellite update only for the assigned branch and repository', async () => {
  await using t = await createTestServices();
  const { project } = await setup(t);
  const { queue, kv } = t.services;
  for (const valid of [false, true]) {
    const created = await queue.enqueue(
      { project: project.id, title: 'Build', prompt: 'Build', mode: 'rw' },
      { by: 'test' }
    );
    const lease = await queue.lease({ nodeId: 'satellite' });
    assert.ok(lease);
    const assigned = `vespiary/${created.id}`;
    await queue.markRunning(created.id, lease.leaseToken, { branch: assigned });
    const result = await queue.complete(created.id, lease.leaseToken, {
      metadata: {
        pushed: true,
        commit: next,
        mergeSource: repositoryKey(project.source),
        mergeBranch: valid ? assigned : branch,
        replacedCommit: sha,
      },
    });
    assert.equal(result.metadata.replacedCommit, undefined);
    const keys = await kv.keys(pending);
    assert.equal(keys.length, Number(valid));
    if (valid) {
      const row = await kv.get(pending, keys[0]);
      assert.equal(row.branch, assigned);
      assert.equal(row.sha, sha);
    }
  }
});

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

it('makes no request for a read-only connection and explains once', async () => {
  await using t = await createTestServices();
  const { calls, sweep, warnings } = await setup(t);
  await t.services.git.updateAccount(
    'ci',
    {},
    {
      revision: 0,
      state: {
        baseUrl: 'https://github.com',
        auth: 'fine-grained',
        selection: { ci: 'read' },
        needs: {},
        requestedAt: null,
        inspection: {
          login: 'example',
          scopes: null,
          verifiedAt: 0,
          expiresAt: null,
          repositories: null,
          organizations: null,
          grants: [],
        },
      },
    }
  );
  await sweep();
  await sweep();
  assert.equal(calls.length, 0);
  assert.equal(warnings.length, 1);
});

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
