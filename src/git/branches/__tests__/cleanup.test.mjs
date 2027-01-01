/** @import { FakeCall } from '#test/fake-git-host.mjs' */
/** @import { Project } from '#services/models.d.ts' */
/** @import { GitAccountRecord } from '../../types.d.ts' */
/** @import { Context } from '#git/branches/cleanup.mjs' */
/** @import { Branch } from '../types.d.ts' */
/** @import { FakeRoute, FakeAnswer } from '#test/fake-git-host.mjs' */

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { DAY_MS } from '#core/constants.mjs';
import { git, gitTry } from '#executor/git.mjs';
import {
  archive,
  expireArchives,
  pushTips,
  recoverable,
} from '#git/branches/archive.mjs';
import { cleanup, sweepBranches } from '#git/branches/cleanup.mjs';
import { watchPush } from '#git/branches/ownership.mjs';
import { batchSize } from '#git/branches/plan.mjs';
import { pending } from '#git/ci/replaced.mjs';
import {
  cleanupDestination,
  githubRepository,
} from '#git/github-repository.mjs';
import { hostDeps } from '#git/host-deps.mjs';
import { finishedWork, saveFinished } from '#git/queue/finished-work.mjs';
import { registerGitRoutes } from '#git/routes.mjs';
import { activeSeries } from '#services/review/state.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { meet } from '#test/meet.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

/** @import { Entry } from '../../queue/merge.mjs' */
/** @import {TestServices} from '#test/types.d.ts' */
const source = 'https://github.com/acme/demo.git';
const root = 'GET https://api.github.com/repos/acme/demo';
const graphql = 'POST https://api.github.com/graphql';
/** An owner's program, as the log has to name it. */
const behind = { actorPersonId: 'pe_owner', tokenId: 't_script' };
/**
 * @param {string[]} patterns - Classic protections
 * @returns {{ body: { data: { repository: { branchProtectionRules: { nodes: { pattern: string; }[]; pageInfo: { hasNextPage: boolean; }; }; }; }; }; }}
 */
function classic(patterns) {
  return {
    body: {
      data: {
        repository: {
          branchProtectionRules: {
            nodes: patterns.map(pattern => ({ pattern })),
            pageInfo: { hasNextPage: false },
          },
        },
      },
    },
  };
}

/** Build a real squash and keep GitHub policy responses under test control.
 * @param {TestServices} t - Temporary primary
 * @returns {Promise<{ project: Project; account: GitAccountRecord; ctx: Context; sha: string; scan: (request?: { confirm?: string; restore?: string; }) => Promise<{ restored: { name: string; sha: string; expires: number; }; remove?: undefined; keep?: undefined; confirm?: undefined; groups?: undefined; backups?: undefined; paused?: undefined; deleted?: undefined; } | { remove: (Branch & { reason: string; })[]; keep: { name: string; reason: string; }[]; confirm: string; groups: { remove: { reason: string; count: number | undefined; names: string[] | undefined; }[]; keep: { reason: string; count: number | undefined; names: string[] | undefined; }[]; }; backups: { name: string; sha: string; expires: number; }[]; paused: boolean; restored?: undefined; deleted?: undefined; } | { deleted: (Branch & { reason: string; })[]; keep: { name: string; reason: string; }[]; groups: { remove: { reason: string; count: number | undefined; names: string[] | undefined; }[]; keep: { reason: string; count: number | undefined; names: string[] | undefined; }[]; }; backups: { name: string; sha: string; expires: number; }[]; restored?: undefined; remove?: undefined; confirm?: undefined; paused?: undefined; }>; restore: (name: string) => Promise<void>; settle: () => Promise<void>; add: (state?: string, status?: string | null, round?: string) => Promise<{ id: string; name: string; branch: { name: string; protected: boolean; commit: { sha: string; }; }; }>; publish: (target?: string, name?: string) => Promise<void>; commit: (parent: string, files: Record<string, string | null>) => Promise<string>; work: (head: string, metadata?: Record<string, unknown>) => Promise<{ id: string; name: string; branch: { name: string; protected: boolean; commit: { sha: string; }; }; }>; branches: { name: string; protected: boolean; commit: { sha: string; }; }[]; pulls: { head: { ref: string; }; base: { ref: string; }; }[]; options: { cwd: string; env: { PATH: string; HOME: string; GIT_CONFIG_NOSYSTEM: string; GIT_AUTHOR_NAME: string; GIT_AUTHOR_EMAIL: string; GIT_COMMITTER_NAME: string; GIT_COMMITTER_EMAIL: string; }; }; info: { full_name: string; default_branch: string; delete_branch_on_merge: boolean; }; host: { fetch: (url: string, init?: any) => Promise<Response>; calls: FakeCall[]; }; routes: Record<string, FakeRoute | FakeAnswer>; base: string; }>}
 */
async function setup(t) {
  const project = await t.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source,
    defaultBranch: 'main',
    pushBranches: true,
  });
  const account = await t.services.git.createAccount({
    label: 'gh',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    secret: 'fake',
    isDefault: true,
  });
  const cwd = t.paths.home;
  const env = {
    PATH: process.env.PATH ?? '/usr/bin',
    HOME: cwd,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const remote = join(cwd, 'remote.git');
  const options = { cwd: remote, env };
  /**
   * @param {string[]} args - Git command
   * @returns {Promise<string>}
   */
  const run = (...args) => git(args, { cwd, env });
  await run('init', '--bare', '--template=', remote);
  await run('init', '--template=', '-b', 'main');
  await run('commit', '--allow-empty', '-m', 'initial');
  const initial = await run('rev-parse', 'HEAD');
  await writeFile(join(cwd, 'file'), 'change');
  await run('add', 'file');
  await run('commit', '-m', 'work');
  const tip = await run('rev-parse', 'HEAD');
  const sha = tip.trim();
  await run('commit', '--amend', '-m', 'squashed');
  await run('push', remote, 'main', `${sha}:refs/heads/work`);
  /** @type {{name:string,protected:boolean,commit:{sha:string}}[]} */
  const branches = [];
  /** @type {{head:{ref:string},base:{ref:string}}[]} */
  const pulls = [];
  const info = {
    full_name: 'acme/demo',
    default_branch: 'main',
    delete_branch_on_merge: false,
  };
  /** @type {Parameters<typeof createFakeHost>[0]} */
  const routes = {
    [root]: { body: info },
    [`${root}/pulls`]: { body: pulls },
    [`${root}/branches`]: ({ url }) => {
      const start = (Number(new URL(url).searchParams.get('page')) - 1) * 100;
      return { body: branches.slice(start, start + 100) };
    },
  };
  const host = createFakeHost(routes);
  const ctx = /** @type {Parameters<typeof cleanup>[0]} */ (
    /** @type {unknown} */ ({
      ...t,
      isLeader: () => true,
      log: { warn: () => {} },
      host: hostDeps(t, host),
    })
  );
  /** @param {string} [state] - Completion
   * @param {string|null} [status] - Review status
   * @param {string} [round] - End of the branch name
   * @returns {Promise<{ id: string; name: string; branch: { name: string; protected: boolean; commit: { sha: string; }; }; }>}
   */
  async function add(state = 'cancelled', status = null, round = '') {
    const { id } = await t.services.queue.enqueue(
      { project: project.id, title: 'job', prompt: 'work' },
      { by: 'cli' }
    );
    const name = `vespiary/${id}${round}`;
    const branch = { name, protected: false, commit: { sha } };
    await t.store.run(
      'UPDATE jobs SET branch=?,state=?,review_status=?,metadata=?,finished_at=? WHERE id=?',
      [
        name,
        state,
        status,
        JSON.stringify({
          commit: sha,
          baseCommit: initial.trim(),
          pushed: true,
        }),
        t.clock.now(),
        id,
      ]
    );
    routes[`${root}/branches/${encodeURIComponent(name)}`] = { body: branch };
    branches.push(branch);
    return { id, name, branch };
  }
  /**
   * @param {{confirm?:string,restore?:string}} [request] - Cleanup operation
   * @returns {Promise<{ restored: { name: string; sha: string; expires: number; }; remove?: undefined; keep?: undefined; confirm?: undefined; groups?: undefined; backups?: undefined; paused?: undefined; deleted?: undefined; } | { remove: (Branch & { reason: string; })[]; keep: { name: string; reason: string; }[]; confirm: string; groups: { remove: { reason: string; count: number | undefined; names: string[] | undefined; }[]; keep: { reason: string; count: number | undefined; names: string[] | undefined; }[]; }; backups: { name: string; sha: string; expires: number; }[]; paused: boolean; restored?: undefined; deleted?: undefined; } | { deleted: (Branch & { reason: string; })[]; keep: { name: string; reason: string; }[]; groups: { remove: { reason: string; count: number | undefined; names: string[] | undefined; }[]; keep: { reason: string; count: number | undefined; names: string[] | undefined; }[]; }; backups: { name: string; sha: string; expires: number; }[]; restored?: undefined; remove?: undefined; confirm?: undefined; paused?: undefined; }>}
   */
  const scan = (request = {}) =>
    cleanup(
      ctx,
      { project: project.id, behind, ...request },
      'token:n8n',
      remote
    );
  /** Restore over the API, where Git is told to reach the test remote.
   * @param {string} name - Deleted branch */
  const restore = async name => {
    const local = await archive(cwd, project, {});
    await git(['config', `url.${remote}.insteadOf`, source], local);
    /** @type {any[]} */
    const mounted = [];
    const app = { route: (/** @type {any} */ spec) => mounted.push(spec) };
    await registerGitRoutes(/** @type {any} */ (app), /** @type {any} */ (ctx));
    const { handler } = mounted.find(({ url }) => url === '/git/cleanup');
    await handler({
      body: { project: project.id, restore: name },
      auth: {
        role: 'admin',
        actor: 'token:n8n',
        via: 'token',
        personId: behind.actorPersonId,
        tokenId: behind.tokenId,
      },
    });
  };
  /** @param {string} parent - Commit to build on
   * @param {Record<string,string|null>} files - New content, or null to delete
   * @returns {Promise<string>} New commit */
  async function commit(parent, files) {
    await run('checkout', '--quiet', '--detach', parent);
    for (const [name, text] of Object.entries(files)) {
      if (text === null) {
        await run('rm', '--quiet', name);
      } else {
        await writeFile(join(cwd, name), text);
        await run('add', name);
      }
    }
    await run('commit', '--quiet', '--allow-empty', '-m', 'change');
    const head = await run('rev-parse', 'HEAD');
    return head.trim();
  }
  /** Publish work of its own on a new job branch.
   * @param {string} head - Commit
   * @param {Record<string,unknown>} [metadata] - More about the job
   * @returns {Promise<{ id: string; name: string; branch: { name: string; protected: boolean; commit: { sha: string; }; }; }>}
   */
  async function work(head, metadata = {}) {
    const job = await add('succeeded');
    job.branch.commit.sha = head;
    await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
      JSON.stringify({ commit: head, pushed: true, ...metadata }),
      job.id,
    ]);
    return job;
  }
  /** Let the retention pass for work that is on its target now. */
  async function settle() {
    await scan();
    t.clock.advance(3 * DAY_MS);
  }
  /** Publish in one push.
   * @param {string} [target] - New tip of a target
   * @param {string} [name] - That branch */
  async function publish(target, name = 'main') {
    if (target) {
      await run('push', '--force', remote, `${target}:refs/heads/${name}`);
    }
    await run(
      'push',
      remote,
      ...branches.map(b => `${b.commit.sha}:refs/heads/${b.name}`)
    );
  }
  return {
    project,
    account,
    ctx,
    sha,
    scan,
    restore,
    settle,
    add,
    publish,
    commit,
    work,
    branches,
    pulls,
    options,
    info,
    host,
    routes,
    base: initial.trim(),
  };
}

for (const round of ['', '-r1']) {
  it(`checks squash equivalence, rechecks protection, archives, leases and restores until expiry (vespiary/<id>${round})`, async () => {
    await using t = await createTestServices();
    const f = await setup(t);
    const { id, name, branch } = await f.add('succeeded', null, round);
    await f.publish();
    await t.services.kv.set('merge.queue', 'old', {
      project: f.project.id,
      base: 'main',
      entries: [{ id, head: f.sha, state: 'removed', reviewedBase: f.base }],
    });
    const young = await f.scan();
    assert.equal(
      young.keep?.[0].reason,
      'already on the target, kept for 2 days'
    );
    t.clock.advance(2 * DAY_MS);
    const plan = await f.scan();
    assert.equal(plan.remove?.[0].reason, 'already on the target');
    const input = { confirm: plan.confirm };
    f.info.delete_branch_on_merge = true;
    await assert.rejects(f.scan(input), /plan changed/);
    f.info.delete_branch_on_merge = false;
    const key = `${root}/branches/${encodeURIComponent(name)}`;
    f.routes[key] = { body: { ...branch, protected: true } };
    await assert.rejects(f.scan(input), /plan changed/);
    f.routes[key] = { body: branch };
    const before = await t.services.kv.keys(pending);
    assert.deepEqual(before, []);
    const result = await f.scan(input);
    assert.equal(result.deleted?.length, 1);
    const [queued] = await t.services.kv.keys(pending);
    const move = await t.services.kv.get(pending, queued);
    assert.equal(move.branch, name);
    assert.equal(move.sha, f.sha);
    const absent = await gitTry(
      ['rev-parse', '--verify', `refs/heads/${name}`],
      f.options
    );
    assert.equal(absent, null);
    const audit = await t.services.audit.list({ action: 'git.branch.deleted' });
    assert.equal(audit[0].data.reason, 'already on the target');
    assert.equal(audit[0].actorPersonId, behind.actorPersonId);
    assert.equal(audit[0].tokenId, behind.tokenId);
    f.branches.length = 0;
    const archived = await f.scan();
    assert.equal(archived.backups?.[0].name, name);
    f.routes[`${root}/rules/branches/${encodeURIComponent(name)}`] = {
      body: [],
    };
    f.routes[graphql] = classic([]);
    await f.restore(name);
    const [back] = await t.services.audit.list({
      action: 'git.branch.restored',
    });
    assert.equal(back.actorPersonId, behind.actorPersonId);
    assert.equal(back.tokenId, behind.tokenId);
    f.branches.push(branch);
    const grace = await f.scan();
    assert.equal(grace.remove?.length, 0);
    const restored = await git(['rev-parse', `refs/heads/${name}`], f.options);
    assert.equal(restored.trim(), f.sha);
    const local = await archive(t.paths.home, f.project, {});
    await assert.rejects(
      pushTips(local, f.options.cwd, [{ name, commit: { sha: f.base } }])
    );
    await git(['branch', '-f', name, f.base], f.options);
    await assert.rejects(f.scan({ restore: name }));
    t.clock.advance(30 * DAY_MS);
    const damaged = join(t.paths.home, 'branch-archive', '0'.repeat(64));
    await mkdir(damaged);
    await expireArchives(t.paths.home, t.clock.now());
    const rows = await recoverable(local, 0);
    assert.deepEqual(rows, []);
  });
}

for (const driver of DRIVERS) {
  it(`blocks active dependencies even when the branch otherwise qualifies (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const f = await setup(t);
    const protectedBranch = await f.add();
    protectedBranch.branch.protected = true;
    const moved = await f.add();
    moved.branch.commit.sha = f.base;
    const review = await f.add('succeeded', 'paused');
    const pull = await f.add();
    f.pulls.push({ head: { ref: pull.name }, base: { ref: 'main' } });
    const base = await f.add();
    const parent = await f.add();
    const used = await f.add();
    const approval = await f.add();
    const active = await f.add('parked');
    await t.store.run(
      'UPDATE jobs SET base_ref=?,parent_id=?,metadata=? WHERE id=?',
      [
        `origin/${base.name}`,
        parent.id,
        JSON.stringify({ commit: f.sha, fixBranch: used.name }),
        active.id,
      ]
    );
    const entries = [];
    for (const state of [
      'waiting',
      'blocked',
      'failed',
      'landing',
      'unknown: verify',
    ]) {
      const job = await f.add();
      entries.push({
        state,
        id: job.id,
        sourceBranch: job.name,
        head: 'b'.repeat(40),
      });
    }
    await t.services.kv.set('merge.queue', 'old', {
      project: f.project.id,
      base: 'main',
      entries,
    });
    await f.publish();
    t.clock.advance(8 * DAY_MS);
    await t.services.approvals.create({
      kind: 'git.push',
      summary: 'push',
      requestedBy: 'cli',
      jobId: approval.id,
    });
    const plan = await f.scan();
    assert.deepEqual(plan.remove, []);
    const reasons = new Map(plan.keep?.map(row => [row.name, row.reason]));
    assert.equal(reasons.get(protectedBranch.name), 'protected');
    assert.equal(reasons.get(moved.name), 'tip changed');
    assert.equal(reasons.get(review.name), 'open review');
    assert.equal(reasons.get(pull.name), 'open pull request');
    assert.equal(reasons.get(approval.name), 'pending approval');
    for (const job of [base, parent, used, active]) {
      assert.equal(reasons.get(job.name), 'unfinished job');
    }
    for (const row of entries) {
      assert.equal(reasons.get(row.sourceBranch), `merge queue: ${row.state}`);
    }
  });
}

it('stops after three failed ticks with one alert', async () => {
  await using t = await createTestServices();
  const f = await setup(t);
  const healthy = f.routes[root];
  f.routes[root] = { status: 500 };
  for (let i = 0; i < 5; i++) {
    await sweepBranches(f.ctx);
  }
  assert.equal(f.host.calls.length, 3);
  const alerts = await t.services.eventsLog.list({ types: ['alert'] });
  assert.equal(alerts.filter(a => a.data.kind === 'git.cleanup').length, 1);
  f.routes[root] = healthy;
  const preview = await f.scan();
  assert.equal(preview.paused, true);
  assert.deepEqual(preview.remove, []);
  const repeated = await f.scan();
  assert.equal(repeated.paused, true);
  const result = await f.scan({ confirm: preview.confirm });
  assert.deepEqual(result.deleted, []);
  const resumed = await f.scan();
  assert.equal(resumed.paused, false);
});

it('honours the shared GitHub cooldown across ticks', async () => {
  await using t = await createTestServices();
  const f = await setup(t);
  f.routes[root] = { status: 429, headers: { 'retry-after': '3600' } };
  await sweepBranches(f.ctx);
  await sweepBranches(f.ctx);
  assert.equal(f.host.calls.length, 1);
  t.clock.advance(3600001);
  await sweepBranches(f.ctx);
  assert.equal(f.host.calls.length, 2);
});

it('keeps the branches of every open review', async () => {
  await using t = await createTestServices();
  const f = await setup(t);
  for (const status of activeSeries) {
    await f.add('succeeded', status);
  }
  await f.publish();
  t.clock.advance(8 * DAY_MS);
  const plan = await f.scan();
  assert.deepEqual(plan.remove, []);
  assert.equal(
    plan.keep?.filter(row => row.reason === 'open review').length,
    activeSeries.length
  );
});

it('scopes cleanup Git URLs and credentials to the validated installation', async () => {
  await using t = await createTestServices();
  const { account } = await setup(t);
  for (const prefix of ['', '/forge', '/org/forge']) {
    const base = `https://github.com${prefix}`;
    const { gitUrl, credential } = cleanupDestination(base, 'acme/demo', {
      account,
      token: 'fake',
      expiresAt: null,
    });
    assert.equal(gitUrl, `${base}/acme/demo.git`);
    assert.equal(credential.host, 'github.com');
    assert.equal(credential.installationPath, prefix);
  }
});

it('refuses restore when live creation rules protect the branch or cannot be verified', async () => {
  await using t = await createTestServices();
  const f = await setup(t);
  const { name } = await f.add();
  await f.publish();
  await f.settle();
  const plan = await f.scan();
  await f.scan({ confirm: plan.confirm });
  f.branches.length = 0;
  for (const [rules, patterns, error] of /** @type {const} */ ([
    [{ body: [{ type: 'creation' }] }, classic([]), /host protects/],
    [{ status: 403 }, classic([]), /cannot verify/],
    [{ body: [] }, classic([name]), /host protects/],
    [{ body: [] }, { status: 503 }, /cannot verify/],
  ])) {
    f.routes[`${root}/rules/branches/${encodeURIComponent(name)}`] = rules;
    f.routes[graphql] = patterns;
    await assert.rejects(f.scan({ restore: name }), error);
    const tip = await gitTry(
      ['rev-parse', '--verify', `refs/heads/${name}`],
      f.options
    );
    assert.equal(tip, null);
  }
});

/** @param {Awaited<ReturnType<Awaited<ReturnType<typeof setup>>['scan']>>} plan - Preview
 * @returns {Map<string,string>} Reason by branch, with + for a removal */
const reasons = plan =>
  new Map([
    ...(plan.keep ?? []).map(
      row => /** @type {const} */ ([row.name, row.reason])
    ),
    ...(plan.remove ?? []).map(
      row => /** @type {const} */ ([row.name, `+ ${row.reason}`])
    ),
  ]);

it('works through a backlog in small batches after the retention', async () => {
  await using t = await createTestServices();
  const f = await setup(t);
  for (let i = 0; i < 105; i++) {
    await f.add(i % 2 ? 'succeeded' : 'cancelled');
  }
  await f.publish();
  const young = await f.scan();
  assert.deepEqual(young.remove, []);
  t.clock.advance(2 * DAY_MS);
  const plan = await f.scan();
  assert.equal(plan.remove?.length, batchSize);
  const applied = await f.scan({ confirm: plan.confirm });
  assert.equal(applied.deleted?.length, batchSize);
  const deleted = new Set(applied.deleted?.map(b => b.name));
  f.branches.splice(
    0,
    f.branches.length,
    ...f.branches.filter(b => !deleted.has(b.name))
  );
  const next = await f.scan();
  assert.ok(next.remove?.every(b => !deleted.has(b.name)));
  const refs = await git(
    ['for-each-ref', '--format=%(refname)', 'refs/heads/vespiary'],
    f.options
  );
  assert.equal(refs.trim().split('\n').length, 105 - batchSize);
  await t.services.settings.update('gitPolicy', { retentionDays: 0 });
  const disabled = await f.scan();
  assert.deepEqual(disabled.remove, []);
});

it('never removes work that is not on the target', async () => {
  await using t = await createTestServices();
  const f = await setup(t);
  const base = await f.commit(f.base, { shared: 'one\ntwo\nthree\n' });
  const change = { shared: 'one\n2\nthree\n', extra: 'x\n' };
  const head = await f.commit(base, change);
  const missing = await f.commit(base, { other: 'y\n' });
  const cancelled = await f.work(missing);
  const failed = await f.work(missing);
  for (const [state, job] of /** @type {const} */ ([
    ['cancelled', cancelled],
    ['failed', failed],
  ])) {
    await t.store.run('UPDATE jobs SET state=? WHERE id=?', [state, job.id]);
  }
  const complete = await f.work(head);
  // A follow-up that takes back what its parent added leaves the target alone
  // when only the whole branch is compared.
  const followup = await f.commit(head, { extra: null });
  const removal = await f.work(followup, { fixOf: complete.id });
  const nothing = await f.commit(base, {});
  const empty = await f.work(nothing);
  const unknown = 'vespiary/j_0000000000000000000000';
  const custom = `${complete.name}-r2`;
  for (const name of [unknown, custom]) {
    f.branches.push({ ...complete.branch, name });
  }

  const other = await f.commit(base, { 'someone-else': 'z\n' });
  const partial = await f.commit(other, { shared: change.shared });
  await f.publish(partial);
  t.clock.advance(400 * DAY_MS);
  await f.settle();
  const before = await f.scan();
  // Without the file it takes back, the follow-up only holds the shared change.
  assert.deepEqual(
    before.remove?.map(row => row.name),
    [removal.name]
  );
  assert.equal(reasons(before).get(complete.name), 'not on the target');

  // One commit of a person with the work of several jobs.
  const batch = await f.commit(partial, { extra: change.extra });
  await f.publish(batch);
  await f.settle();
  const batched = await f.scan();
  const plan = reasons(batched);
  assert.equal(plan.get(complete.name), '+ already on the target');
  for (const job of [cancelled, failed, removal, empty]) {
    assert.equal(plan.get(job.name), 'not on the target');
  }
  assert.equal(plan.get(unknown), 'no matching job');
  assert.equal(plan.get(custom), 'no matching job');

  const later = await f.commit(batch, { shared: 'one\n22\nthree\n' });
  await f.publish(later);
  const after = await f.scan();
  assert.equal(reasons(after).get(complete.name), 'not on the target');
});

it('compares a branch with the target of its job, not with the default branch', async () => {
  await using t = await createTestServices();
  const f = await setup(t);
  const base = await f.commit(f.base, { shared: 'one\ntwo\nthree\n' });
  const newer = await f.commit(base, { other: 'y\n' });
  const fix = { shared: 'one\n2\nthree\n', extra: 'x\n' };
  const fixed = await f.commit(newer, fix);
  // The fix is on the default branch and still has to reach the old release.
  const head = await f.commit(base, fix);
  const release = 'release/1.x';
  const backport = await f.work(head, { baseCommit: base });
  const repair = await f.work(head);
  const again = await f.work(head);
  const stacked = await f.work(head, { baseCommit: head });
  const integration = await f.work(head, { mergeHead: head });
  const usual = await f.work(head);
  const jobs = [backport, repair, again, stacked, integration];
  for (const [job, ref, checkout, parent, creator] of /** @type {const} */ ([
    [backport, `origin/${release}`, release, null, 'cli'],
    [repair, head, null, backport.id, 'cli'],
    [again, base, null, null, 'cli'],
    [stacked, backport.name, backport.name, null, 'cli'],
    [integration, base, null, backport.id, 'merge-queue'],
  ])) {
    await t.store.run(
      'UPDATE jobs SET base_ref=?,checked_out_base=?,parent_id=?,created_by=? WHERE id=?',
      [ref, checkout, parent, creator, job.id]
    );
  }
  await t.store.run(
    "INSERT INTO job_relations (job_id,related_id,relation,created_by,reason,created_at) VALUES (?,?,'rerunOf','cli','rerun',?)",
    [again.id, backport.id, t.clock.now()]
  );
  await f.publish(fixed);
  await f.publish(base, release);
  await f.settle();
  const early = await f.scan();
  assert.deepEqual(
    early.remove?.map(row => row.name),
    [usual.name]
  );
  for (const job of jobs) {
    assert.equal(reasons(early).get(job.name), 'not on the target');
  }

  const landed = await f.commit(base, { ...fix, more: 'z\n' });
  await f.publish(landed, release);
  await f.settle();
  const late = await f.scan();
  for (const job of jobs) {
    assert.equal(reasons(late).get(job.name), '+ already on the target');
  }

  await git(['update-ref', '-d', `refs/heads/${release}`], f.options);
  const gone = await f.scan();
  assert.equal(reasons(gone).get(backport.name), 'not on the target');
});

it('trusts the queue only while the commit that landed is on its target', async () => {
  await using t = await createTestServices();
  const f = await setup(t);
  const base = await f.commit(f.base, { a: '1\n', b: '1\n', c: '1\n' });
  const first = await f.commit(base, { a: '2\n' });
  const last = await f.commit(first, { a: '3\n' });
  const round = await f.work(first);
  const landed = await f.work(last, { baseCommit: base });
  await t.store.run(
    "UPDATE jobs SET review_root=?,review_status='approved' WHERE id IN (?,?)",
    [round.id, round.id, landed.id]
  );
  // Another job stands on an earlier round without being part of its review.
  const inside = await f.work(first);
  const memberHead = await f.commit(base, { b: '2\n' });
  const member = await f.work(memberHead);
  const originHead = await f.commit(base, { c: '2\n' });
  const origin = await f.work(originHead);
  const repairHead = await f.commit(base, { c: '3\n' });
  const repair = await f.work(repairHead);
  // Two members of one batch, then the repair of a third job.
  const one = await f.commit(base, { a: '3\n' });
  const two = await f.commit(one, { b: '2\n' });
  const three = await f.commit(two, { c: '3\n' });
  const tip = await f.commit(three, { a: '4\n', b: '4\n', c: '4\n' });
  const entry = { reviewedAt: 0, reviewedBase: base, depends: [] };
  const gate = { of: origin.id, chain: [origin.id], attempts: 1 };
  /**
   * @param {string} state - Progress of the repair
   * @returns {Promise<void>}
   */
  const queue = state =>
    t.services.kv.set('merge.queue', 'main', {
      project: f.project.id,
      base: 'main',
      entries: [
        {
          ...entry,
          id: landed.id,
          head: last,
          state: 'landed',
          candidate: one,
        },
        {
          ...entry,
          id: member.id,
          head: memberHead,
          state: 'landed',
          candidate: two,
        },
        {
          ...entry,
          id: origin.id,
          head: originHead,
          state: 'superseded',
          supersededBy: repair.id,
        },
        {
          ...entry,
          id: repair.id,
          head: repairHead,
          state,
          candidate: three,
          gate,
        },
      ],
    });
  await queue('waiting');
  await f.publish(tip);
  t.clock.advance(3 * DAY_MS);
  const held = await f.scan();
  const waiting = reasons(held);
  assert.equal(waiting.get(landed.name), '+ landed');
  assert.equal(waiting.get(member.name), '+ landed');
  assert.equal(waiting.get(round.name), '+ superseded');
  assert.equal(waiting.get(inside.name), 'not on the target');
  assert.equal(waiting.get(origin.name), 'merge queue: waiting');
  assert.equal(waiting.get(repair.name), 'merge queue: waiting');

  await queue('landed');
  const settled = await f.scan();
  const done = reasons(settled);
  assert.equal(done.get(origin.name), '+ landed');
  assert.equal(done.get(repair.name), '+ landed');

  await f.publish(base);
  const rewritten = await f.scan();
  assert.deepEqual(rewritten.remove, []);
});

it('still knows what landed after the queue dropped its history', async () => {
  await using t = await createTestServices();
  const f = await setup(t);
  const base = await f.commit(f.base, { a: '1\n' });
  const head = await f.commit(base, { a: '2\n' });
  const work = await f.work(head);
  // Without the record nothing shows that the changed line ever landed.
  const candidate = await f.commit(base, { a: '2\n', batch: 'x\n' });
  const tip = await f.commit(candidate, { a: '3\n' });
  await f.publish(tip);
  t.clock.advance(3 * DAY_MS);
  const unknown = await f.scan();
  assert.equal(reasons(unknown).get(work.name), 'not on the target');

  const receipt = JSON.stringify([f.project.id, f.project.source, work.name]);
  await t.services.kv.set('git-created', receipt, { commit: head });
  /** @type {Entry} */
  const entry = {
    id: work.id,
    head,
    candidate,
    reviewedBase: base,
    reviewedAt: 0,
    leftAt: 1,
    review: 'j_review',
    priority: 0,
    depends: [],
    state: 'landed',
    sourceBranch: work.name,
  };
  const lane = {
    project: f.project.id,
    name: 'demo',
    base: 'main',
    key: 'k',
    terms: 't',
    paused: false,
    entries: [entry],
  };
  await saveFinished(t.services, f.project, lane, entry);
  const plan = await f.scan();
  assert.equal(reasons(plan).get(work.name), '+ landed');
  const kept = await finishedWork(t.services, f.project);
  assert.equal(kept.length, 1);
  await f.scan({ confirm: plan.confirm });
  f.branches.length = 0;
  await f.scan();
  const left = await finishedWork(t.services, f.project);
  assert.deepEqual(left, []);
});

it('scopes identical landing heads to their target and review', async () => {
  await using t = await createTestServices();
  const f = await setup(t);
  const head = await f.commit(f.base, { change: 'reviewed' });
  const candidate = await f.commit(f.base, { change: 'integrated' });
  const owner = await f.work(head);
  const release = 'release/1.x';
  const unrelated = await f.work(head);
  const backport = await f.work(head);
  await t.store.run('UPDATE jobs SET base_ref=? WHERE id=?', [
    release,
    backport.id,
  ]);
  const cases = [
    { job: owner, expected: '+ landed' },
    { job: unrelated, expected: 'not on the target' },
    { job: backport, expected: 'unknown target' },
  ];
  await t.store.run(
    "UPDATE jobs SET review_root=?,review_status='approved' WHERE id IN (?,?)",
    [owner.id, owner.id, backport.id]
  );
  await f.publish(candidate);
  await f.publish(f.base, release);
  t.clock.advance(3 * DAY_MS);
  const before = await f.scan();
  assert.deepEqual(before.remove, []);
  await t.services.kv.set('merge.queue', 'main', {
    project: f.project.id,
    base: 'main',
    entries: [
      {
        id: owner.id,
        head,
        candidate,
        state: 'landed',
        reviewedAt: 0,
        reviewedBase: f.base,
        depends: [],
      },
    ],
  });
  const after = await f.scan();
  const decisions = reasons(after);
  for (const { job, expected } of cases) {
    assert.equal(decisions.get(job.name), expected, job.name);
  }
});

it('deletes no backport whose commits landed for another job', async () => {
  await using t = await createTestServices();
  const f = await setup(t);
  const base = await f.commit(f.base, { shared: 'one\n' });
  const first = await f.commit(base, { shared: '1\n' });
  const head = await f.commit(first, { extra: 'x\n' });
  const squashed = await f.commit(base, { shared: '1\n', extra: 'x\n' });
  const tip = await f.commit(squashed, { shared: 'later\n' });
  const release = 'release/1.x';
  const round = await f.work(first);
  const landed = await f.work(head);
  // The same commits again, for a release.
  const early = await f.work(first);
  const backport = await f.work(head);
  await t.store.run(
    "UPDATE jobs SET review_root=?,review_status='approved' WHERE id IN (?,?)",
    [round.id, round.id, landed.id]
  );
  await t.store.run(
    'UPDATE jobs SET base_ref=?,checked_out_base=? WHERE id IN (?,?)',
    [`origin/${release}`, release, early.id, backport.id]
  );
  const entry = { reviewedAt: 0, reviewedBase: base, depends: [], head };
  /** @param {string} target - Queue
   * @param {{id:string}} job - Work it landed
   * @param {string} candidate - The commit that landed
   * @returns {Promise<void>}
   */
  const land = (target, job, candidate) =>
    t.services.kv.set('merge.queue', target, {
      project: f.project.id,
      base: target,
      entries: [{ ...entry, id: job.id, state: 'landed', candidate }],
    });
  await land('refs/heads/main', landed, squashed);
  await f.publish(tip);
  await f.publish(base, release);
  await f.settle();
  const plan = await f.scan();
  const before = reasons(plan);
  assert.equal(before.get(landed.name), '+ landed');
  assert.equal(before.get(round.name), '+ superseded');
  for (const job of [early, backport]) {
    assert.equal(before.get(job.name), 'not on the target');
  }
  const applied = await f.scan({ confirm: plan.confirm });
  assert.equal(applied.deleted?.length, 2);
  const kept = await git(['rev-parse', `refs/heads/${backport.name}`], {
    ...f.options,
  });
  assert.equal(kept.trim(), head);

  // Its own landing counts, but not one on another branch.
  f.branches.splice(0, 2);
  await land('refs/heads/main', backport, squashed);
  const elsewhere = await f.scan();
  assert.equal(reasons(elsewhere).get(backport.name), 'not on the target');
  await land(`refs/remotes/origin/${release}`, backport, tip);
  await f.publish(tip, release);
  const both = await f.scan();
  assert.equal(reasons(both).get(backport.name), '+ landed');
  assert.equal(reasons(both).get(early.name), 'not on the target');
});

it('keeps a branch for the full retention after somebody lands it by hand', async () => {
  await using t = await createTestServices();
  const f = await setup(t);
  const base = await f.commit(f.base, { shared: 'one\n' });
  const head = await f.commit(base, { shared: '1\n' });
  const { name } = await f.work(head);
  await f.publish(base);
  t.clock.advance(30 * DAY_MS);
  const waiting = await f.scan();
  assert.equal(reasons(waiting).get(name), 'not on the target');

  await f.publish(head);
  const found = await f.scan();
  assert.equal(reasons(found).get(name), 'landed, kept for 2 days');
  t.clock.advance(DAY_MS);
  // It stays known while something else holds the branch.
  f.pulls.push({ head: { ref: name }, base: { ref: 'main' } });
  const open = await f.scan();
  assert.equal(reasons(open).get(name), 'open pull request');
  f.pulls.length = 0;
  t.clock.advance(DAY_MS);
  const over = await f.scan();
  assert.equal(reasons(over).get(name), '+ landed');

  // Taken back and landed again.
  await f.publish(base);
  await f.scan();
  await f.publish(head);
  const relanded = await f.scan();
  assert.equal(reasons(relanded).get(name), 'landed, kept for 2 days');
});

it('ends an approval whose branch was deleted elsewhere, but not for its own cleanup', async () => {
  await using t = await createTestServices();
  const f = await setup(t);
  const gone = await f.add('succeeded', 'approved');
  const pruned = await f.add('succeeded', 'approved');
  await f.publish();
  for (const { id, name } of [gone, pruned]) {
    await t.store.run('UPDATE jobs SET review_data=? WHERE id=?', [
      JSON.stringify({ approvedSha: f.sha, workId: id }),
      id,
    ]);
    const key = JSON.stringify([f.project.id, source, name]);
    await t.services.kv.set('git-created', key, { commit: f.sha });
  }
  await f.settle();
  f.branches.shift();
  const plan = await f.scan();
  await f.scan({ confirm: plan.confirm });
  f.branches.length = 0;
  await f.scan();
  const [left, kept] = await Promise.all([
    t.services.jobs.get(gone.id),
    t.services.jobs.get(pruned.id),
  ]);
  assert.equal(left.autopilot?.status, 'superseded');
  assert.equal(kept.autopilot?.status, 'approved');
});

for (const [checkout, expected] of [
  ['main', '+ landed'],
  ['origin/main', 'not on the target'],
  [null, 'unknown target'],
]) {
  it(`scopes qualified cleanup proof to the recorded checkout (${checkout ?? 'unknown'})`, async () => {
    await using t = await createTestServices();
    const f = await setup(t);
    const head = await f.commit(f.base, { change: 'reviewed' });
    const candidate = await f.commit(f.base, {
      change: 'reviewed',
      batch: 'other work',
    });
    const reverted = await f.commit(candidate, { change: null, batch: null });
    const work = await f.work(head);
    await t.store.run(
      'UPDATE jobs SET base_ref=?,checked_out_base=? WHERE id=?',
      ['origin/main', checkout, work.id]
    );
    await f.publish(reverted);
    await f.publish(f.base, 'origin/main');
    await t.services.kv.set('merge.queue', 'qualified', {
      project: f.project.id,
      base: 'refs/heads/main',
      entries: [
        {
          id: work.id,
          head,
          candidate,
          state: 'landed',
          reviewedAt: 0,
          depends: [],
        },
      ],
    });
    t.clock.advance(3 * DAY_MS);
    const plan = await f.scan();
    assert.equal(reasons(plan).get(work.name), expected);
  });
}

for (const driver of DRIVERS) {
  for (const [kind, look] of [
    ['approved work', 'the branches are listed'],
    ['the work of a job', 'the branches are listed'],
    ['the work of a satellite', 'the branches are listed'],
    ['the work of a job', 'its branch is looked up'],
  ]) {
    it(`keeps the review of ${kind} pushed while ${look} (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const f = await setup(t);
      const { jobs, nodes, queue } = t.services;
      await nodes.register({
        id: 'node',
        name: 'n',
        role: 'standalone',
        version: '1',
        platform: 'linux',
      });
      const { id } = await queue.enqueue(
        { project: f.project.id, title: 'work', prompt: 'edit' },
        { by: 'cli' }
      );
      const name = `vespiary/${id}`;
      const { leaseToken } = /** @type {any} */ (
        await queue.lease({ nodeId: 'node' })
      );
      await queue.markRunning(id, leaseToken, { branch: name });
      const complete = (pushed = true) =>
        queue.complete(id, leaseToken, {
          resultSummary: 'done',
          metadata: {
            commit: f.sha,
            baseCommit: f.base,
            commits: 1,
            pushed,
            mergeBranch: name,
          },
        });
      const approved = kind === 'approved work';
      if (approved) {
        await complete(false);
        await t.store.run(
          "UPDATE jobs SET review_status='approved', review_data=? WHERE id=?",
          [JSON.stringify({ workId: id, approvedSha: f.sha, history: [] }), id]
        );
      }
      const satellite = kind === 'the work of a satellite';
      if (satellite) {
        // Its branch is known from an earlier push of the primary.
        await t.services.kv.set(
          'git-created',
          JSON.stringify([f.project.id, source, name]),
          { commit: f.base, pushedAt: 1, observedAt: 1 }
        );
      }
      const single = look === 'its branch is looked up';
      const route = single
        ? `${root}/branches/${encodeURIComponent(name)}`
        : `${root}/branches`;
      const listing = /** @type {any} */ (f.routes[route]);
      let pushed = false;
      f.routes[route] = async call => {
        const answer = single
          ? { status: 404, body: { message: 'Branch not found' } }
          : structuredClone(listing(call));
        if (!pushed) {
          pushed = true;
          const note = watchPush(
            /** @type {any} */ (t.services),
            { projectId: f.project.id, jobId: id, now: t.clock.now },
            /** @type {any} */ ({
              pushProject: { sourceKind: 'git', source },
              transport: null,
            })
          );
          t.clock.advance(1);
          if (!satellite) {
            await note?.(name, f.sha, Date.now());
          }
          const job = await jobs.get(id);
          await (approved
            ? jobs.recordPush(job, null, { branch: name })
            : complete());
        }
        return answer;
      };
      if (single) {
        const { get } = await githubRepository(
          /** @type {any} */ (f.ctx),
          f.project
        );
        await get(`/branches/${encodeURIComponent(name)}`).catch(() => null);
      } else {
        await f.scan();
      }
      assert.ok(pushed);
      const after = await jobs.get(id);
      assert.equal(after.autopilot?.status, approved ? 'approved' : 'pending');
    });
  }
}

for (const [driver, when] of DRIVERS.flatMap(name =>
  ['the first', 'later'].map(order => /** @type {const} */ ([name, order]))
)) {
  it(`remembers both of two branches restored at once, ${when} (${driver})`, async context => {
    await using t = await createTestServices({ driver });
    const f = await setup(t);
    const earlier = await f.add();
    const one = await f.add();
    const two = await f.add();
    await f.publish();
    await f.scan();
    t.clock.advance(8 * DAY_MS);
    const plan = await f.scan();
    await f.scan({ confirm: plan.confirm });
    f.branches.splice(0);
    f.routes[graphql] = classic([]);
    for (const { name } of [earlier, one, two]) {
      f.routes[`${root}/rules/branches/${encodeURIComponent(name)}`] = {
        body: [],
      };
    }
    const before = when === 'later' ? [earlier.name] : [];
    for (const restore of before) {
      await f.scan({ restore });
    }
    // Both read the list before one of them writes it, unless a lock keeps the
    // second one out.
    meet(context, t.store, [
      ['FROM kv', 'git.restored'],
      ['FROM kv', 'git.restored'],
    ]);
    const { get } = t.services.kv;
    const both = Promise.withResolvers();
    let read = 0;
    context.mock.method(
      t.services.kv,
      'get',
      async (/** @type {Parameters<typeof get>} */ ...args) => {
        const value = await get(...args);
        if (args[0] === 'git.restored' && !t.store.inTx()) {
          read += 1;
          if (read === 2) {
            both.resolve(undefined);
          }
          await Promise.race([both.promise, sleep(1000)]);
        }
        return value;
      }
    );
    await Promise.all([
      f.scan({ restore: one.name }),
      f.scan({ restore: two.name }),
    ]);
    const [key] = await t.services.kv.keys('git.restored');
    const restored = await get('git.restored', key);
    assert.deepEqual(
      Object.keys(restored).toSorted(),
      [...before, one.name, two.name].toSorted()
    );
  });
}
