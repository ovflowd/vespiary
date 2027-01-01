/** @import { Workspace, FinalizeResult } from '../workspace-types.d.ts' */

import assert from 'node:assert/strict';
import { writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { watchPush } from '#git/branches/ownership.mjs';
import { refreshPulls } from '#git/delivery.mjs';
import { hostDeps } from '#git/host-deps.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { by, changes, finding, finish, head, report } from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';

import { finalizeWorkspace } from '../finalize.mjs';
import { gitEnv } from '../git.mjs';
import { publishRound, repositoryIdentity } from '../publish.mjs';
import { checkProtection } from '../push.mjs';
import { createWorkspaceContext } from '../workspace-context.mjs';
import { createWorkspaceManager } from '../workspace.mjs';

/** @import {Observer} from '#git/branches/ownership.mjs' */
/** @import {TestServices} from '#test/types.d.ts' */
/** @import {TestContext} from 'node:test' */
/** @import {Job,Project} from '#services/types.d.ts' */

const branch = 'vespiary/j_0000000000000000000000';

/** Reviewed work on its remote branch, and the checkout of its fix.
 * @param {TestContext} t - Cleanup scope
 * @param {TestServices} services - Test store
 * @param {Observer} [observe] - Host observations
 * @returns {Promise<{ bare: string; env: Record<string,string>; project: Project; first: Workspace; fixOf: (id: string, from: string) => Promise<{ fixCommit: string; push: (advertised?: (refs: string) => string) => Promise<FinalizeResult>; workspace: Workspace; }>; tip: (name: string) => string; }>}
 */
async function setup(t, services, observe) {
  const source = await createSourceRepo();
  t.after(() => rm(source, { recursive: true, force: true }));
  const bare = join(services.paths.home, 'remote.git');
  git(source, ['clone', '--bare', '--quiet', source, bare]);
  git(source, ['remote', 'add', 'origin', bare]);
  const env = gitEnv({
    PATH: process.env.PATH ?? '',
    HOME: services.paths.home,
    GIT_CONFIG_NOSYSTEM: '1',
  });
  const deps = {
    paths: services.paths,
    env,
    log: createLogger({ level: 'silent' }),
  };
  const manager = createWorkspaceManager(deps);
  const project = /** @type {Project} */ ({
    id: 'p_demo',
    name: 'demo',
    sourceKind: 'path',
    source,
  });
  const root = /** @type {Job} */ ({
    id: 'j_0000000000000000000000',
    mode: 'rw',
    branch,
    baseRef: 'main',
    title: 'work',
    metadata: {},
  });
  const first = await manager.prepare(root, project);
  git(first.cwd, ['commit', '--allow-empty', '-m', 'work']);
  git(first.cwd, ['push', 'origin', branch]);
  /** @param {string} id - Fix job
   * @param {string} from - Branch it continues
   * @returns {Promise<{ fixCommit: string; push: (advertised?: (refs: string) => string) => Promise<FinalizeResult>; workspace: Workspace; }>}
   */
  async function fixOf(id, from) {
    const fixCommit = git(bare, ['rev-parse', from]);
    git(source, ['fetch', '--quiet', 'origin']);
    const fix = {
      ...root,
      id,
      branch: from,
      createdBy: 'review-autopilot',
      autopilot: { root: root.id, status: null },
      metadata: { fixBranch: from, fixOf: root.id, fixCommit },
    };
    const workspace = await manager.prepare(fix, project);
    assert.equal(workspace.branch, from);
    assert.equal(git(workspace.cwd, ['rev-parse', 'HEAD']), fixCommit);
    const retry = await manager.prepare(fix, project);
    assert.equal(retry.created, false);
    workspace.repositoryIdentity = await repositoryIdentity(project, {
      cwd: workspace.root,
      env,
    });
    await writeFile(join(workspace.cwd, 'new'), id);
    /**
     * @param {(refs:string)=>string} [advertised] - What the remote admits
     * @returns {Promise<FinalizeResult>}
     */
    const push = (advertised = refs => refs) => {
      const context = createWorkspaceContext(deps);
      const { run } = context;
      context.run = async (args, options) => {
        const output = await run(args, options);
        return args.includes('ls-remote') ? advertised(output) : output;
      };
      return finalizeWorkspace(context, {
        workspace,
        job: fix,
        observe,
        project,
        branchRules: [],
        push: true,
        gitUser: { name: 'Bot', email: null },
        signing: null,
        pushEnv: env,
      });
    };
    return { fixCommit, push, workspace };
  }
  /**
   * @param {string} name - Remote branch
   * @returns {string}
   */
  const tip = name => git(bare, ['rev-parse', name]);
  return { bare, first, fixOf, tip, env, project };
}

it('publishes the pinned continuation to the work branch while retaining the original checkout', async t => {
  await using services = await createTestServices();
  const { first, fixOf, tip } = await setup(t, services);
  const { fixCommit, push } = await fixOf('j_0000000000000000000001', branch);
  const result = await push();
  assert.equal(result.pushed, true, result.error ?? '');
  assert.notEqual(result.commit, fixCommit);
  assert.equal(result.branch, branch);
  assert.equal(tip(branch), result.commit);
  assert.equal(git(first.cwd, ['rev-parse', 'HEAD']), fixCommit);
});

it('publishes the fix of landed work to a branch of its own, where the next round continues', async t => {
  await using services = await createTestServices();
  const { bare, fixOf, tip } = await setup(t, services);
  git(bare, ['update-ref', 'refs/heads/main', branch]);
  const landed = tip('main');
  const fix = await fixOf('j_0000000000000000000001', branch);
  const result = await fix.push();
  const own = 'vespiary/j_0000000000000000000001-r1';
  assert.equal(result.pushed, true, result.error ?? '');
  assert.equal(result.branch, own);
  assert.equal(result.landedTip, landed);
  assert.equal(tip(own), result.commit);
  assert.equal(tip(branch), landed);
  assert.equal(tip('main'), landed);

  const next = await fixOf('j_0000000000000000000002', own);
  const second = await next.push();
  assert.equal(second.pushed, true, second.error ?? '');
  assert.equal(second.branch, own);
  assert.equal(tip(own), second.commit);
});

it('keeps consecutive protected fixes under review across refresh after publication or retry', async t => {
  for (const [retry, owner, early] of [
    [false, false],
    [true, false],
    [true, false, true],
    [false, true],
    [true, true],
  ]) {
    await using services = await createTestServices();
    const api = 'https://api.github.com';
    const url = 'https://github.com/acme/demo.git';
    const project = await services.services.projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: url,
      defaultBranch: 'main',
      providerOverrides: {
        review: { convergence: owner ? 'converge' : 'strict' },
      },
    });
    const protection = { type: /** @type {const} */ ('github'), api };
    const account = {
      kind: /** @type {const} */ ('https'),
      host: 'github.com',
      password: 'fake',
      username: 'x',
      expiresAt: null,
    };
    const observe = watchPush(
      services.services,
      { projectId: project.id, jobId: 'j_test', now: services.clock.now },
      {
        pushProject: { ...project, protection },
        transport: account,
        identity: null,
        signing: null,
        notes: [],
        tools: null,
      }
    );
    assert.ok(observe);
    // The local bare fixture has no host. Probe GitHub on each advertisement
    // and pass successful push observations straight through to the store.
    let advertised = true;
    /** @type {Observer} */
    const probe = async (name, sha, since) => {
      await observe(name, sha, since);
      if (advertised) {
        await checkProtection(
          {
            url,
            account,
            protection,
            branch: name,
            exists: Boolean(sha),
            expected: sha ?? undefined,
            observe,
          },
          host.fetch
        );
      }
      advertised = !advertised;
    };
    const { fixOf, tip, env, project: local } = await setup(t, services, probe);
    const initial = tip(branch);
    const { queue, reviews, jobs, kv, git: accounts } = services.services;
    await accounts.createAccount({
      label: 'gh',
      host: 'github.com',
      hostType: 'github',
      method: 'token',
      secret: 'fake',
      isDefault: true,
    });
    const work = await queue.enqueue(
      { project: project.id, title: 'work', prompt: 'edit', branch },
      by
    );
    await finish(services, 'work', {
      commit: initial,
      pushed: true,
      pullRequest: { number: 12, state: 'open' },
    });
    await kv.set('git-pulls', work.id, {
      source: url,
      project: project.id,
      branch,
      number: 12,
    });
    /** @param {string} commit - Head being reviewed
     * @returns {Promise<string>} Queued fix ID */
    const requestFix = async commit => {
      await reviews.tick();
      const verdict = owner
        ? report(commit, [finding()])
        : changes.replace(head, commit);
      await finish(services, verdict, {
        baseCommit: commit,
      });
      await reviews.tick();
      const [fix] = await queue.list();
      assert.equal(fix.metadata.fixCommit, commit);
      return fix.id;
    };
    const firstId = await requestFix(initial);
    const first = await fixOf(firstId, branch);
    const repo = `${api}/repos/acme/demo`;
    const rules = [{ type: 'required_signatures' }];
    /** @type {Parameters<typeof createFakeHost>[0]} */
    const routes = {
      [`GET ${repo}/activity`]: {
        body: [
          {
            id: 1,
            ref: `refs/heads/${branch}`,
            after: initial,
            before: '0'.repeat(40),
            pushed_at: new Date().toISOString(),
          },
        ],
      },
      [`GET ${repo}/branches/${encodeURIComponent(branch)}`]: () => ({
        body: { name: branch, protected: true, commit: { sha: tip(branch) } },
      }),
      [`GET ${repo}/rules/branches/${encodeURIComponent(branch)}`]: {
        body: rules,
      },
      [`GET ${repo}/pulls/12`]: () => ({
        body: {
          number: 12,
          state: 'open',
          merged_at: null,
          head: { sha: tip(branch), ref: branch },
          base: { ref: 'main' },
        },
      }),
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
    };
    const host = createFakeHost(routes);
    const mock = t.mock.method(globalThis, 'fetch', host.fetch);
    let blocked = retry;
    await observe(branch, initial, Date.now() - 1000);

    const one = await first.push();
    assert.equal(one.pushed, true, one.error ?? '');
    assert.equal(tip(branch), one.commit);
    assert.ok(one.commit);
    await finish(services, 'B1 fixed: first', {
      commit: one.commit,
      pushed: true,
    });
    const id = await requestFix(one.commit);
    const fresh = `vespiary/${id}-r1`;
    routes[`GET ${repo}/rules/branches/${encodeURIComponent(fresh)}`] = () => ({
      body: blocked ? [{ type: 'creation' }] : rules,
    });
    const second = await fixOf(id, branch);
    const two = await second.push();
    assert.ok(two.commit);
    const saved = await finish(
      services,
      'B1 fixed: second\nSweep site: src/feature.mjs#save',
      {
        ...two,
        mergeBranch: two.branch,
        gitError: two.error,
      }
    );
    /** @param {string} expected - Review state */
    const checkStatus = async expected => {
      const current = await jobs.get(work.id);
      assert.equal(current.autopilot?.status, expected);
    };
    if (early) {
      await reviews.tick();
      await finish(services, `VERDICT: APPROVED ${two.commit}`, {
        baseCommit: two.commit,
      });
      await reviews.tick();
      await checkStatus('approved');
    }
    if (retry) {
      assert.match(two.error ?? '', /creation/);
      blocked = false;
      const result = await publishRound(
        {
          id: branch.slice('vespiary/'.length),
          branch,
          recordedBranch: branch,
          start: second.fixCommit,
          commit: two.commit,
          project: local,
          identity: second.workspace.repositoryIdentity,
          env,
          options: { cwd: second.workspace.root, env },
          observe: probe,
        },
        id,
        { moved: true }
      );
      assert.equal(result.branch, fresh);
      await jobs.recordPush(saved, null, result);
    } else {
      assert.equal(two.pushed, true, two.error ?? '');
      assert.equal(two.branch, fresh);
    }
    assert.equal(tip(fresh), two.commit);
    assert.equal(tip(branch), one.commit);
    mock.mock.restore();
    const ctx = /** @type {Parameters<typeof refreshPulls>[0]} */ (
      /** @type {unknown} */ ({
        ...services,
        host: hostDeps(services, host),
        isLeader: () => true,
      })
    );
    const published = await jobs.get(id);
    assert.equal(published.branch, fresh);
    assert.equal(published.metadata.leftBehindTip, one.commit);
    assert.equal(published.metadata.landedTip, undefined);
    if (!early) {
      await reviews.tick();
      await checkStatus('reviewing');
      host.calls.length = 0;
      await refreshPulls(ctx);
      assert.ok(
        host.calls.some(call =>
          call.url.endsWith(`/branches/${encodeURIComponent(branch)}`)
        )
      );
      await checkStatus('reviewing');
      const verdict = owner
        ? report(two.commit, [finding()])
        : `VERDICT: APPROVED ${two.commit}`;
      await finish(services, verdict, {
        baseCommit: two.commit,
      });
      await reviews.tick();
    }
    const expected = owner ? 'needs owner' : 'approved';
    await checkStatus(expected);
    const before = await jobs.get(work.id);
    await refreshPulls(ctx);
    await checkStatus(expected);
    if (owner) {
      const after = await jobs.get(work.id);
      assert.ok(before.autopilot?.approvalId);
      assert.equal(after.autopilot?.approvalId, before.autopilot.approvalId);
    }
    routes[`GET ${repo}/branches/${encodeURIComponent(branch)}`] = retry
      ? { status: 404 }
      : { body: { name: branch, commit: { sha: initial } } };
    await refreshPulls(ctx);
    await checkStatus('superseded');
  }
});

it('reports a work branch that somebody else moved while its fix ran', async t => {
  await using services = await createTestServices();
  const { bare, first, fixOf, tip } = await setup(t, services);
  const { push } = await fixOf('j_0000000000000000000001', branch);
  git(first.cwd, ['commit', '--allow-empty', '-m', 'by hand']);
  git(first.cwd, ['push', 'origin', branch]);
  const byHand = tip(branch);
  const result = await push();
  assert.equal(result.pushed, false);
  assert.match(result.error ?? '', /non-fast-forward/);
  assert.equal(tip(branch), byHand);
  assert.equal(git(bare, ['branch', '--list', '*-r1']), '');
});

for (const foreign of [false, true]) {
  it(`${foreign ? 'never moves the branch of somebody else with the name of a fix' : 'updates the own branch of a fix that runs again'}`, async t => {
    await using services = await createTestServices();
    const { bare, fixOf, tip } = await setup(t, services);
    const own = 'vespiary/j_0000000000000000000001-r1';
    if (foreign) {
      git(bare, ['branch', own, 'main']);
    }
    git(bare, ['update-ref', 'refs/heads/main', branch]);
    const { push, workspace } = await fixOf('j_0000000000000000000001', branch);
    const before = foreign ? tip(own) : undefined;
    const one = await push();
    // Nobody recorded the first attempt, for example after a crash.
    await writeFile(join(workspace.cwd, 'more'), 'second attempt');
    const two = await push();
    assert.equal(one.pushed, !foreign, one.error ?? '');
    assert.equal(two.pushed, !foreign, two.error ?? '');
    assert.notEqual(one.commit, two.commit);
    assert.equal(tip(own), before ?? two.commit);
  });
}

for (const hidden of [false, true]) {
  it(`never pushes to ${hidden ? 'an undisclosed' : 'a known'} alias of a protected branch`, async t => {
    await using services = await createTestServices();
    const { bare, fixOf, tip } = await setup(t, services);
    git(bare, ['update-ref', 'refs/heads/main', branch]);
    git(bare, ['symbolic-ref', `refs/heads/${branch}`, 'refs/heads/main']);
    const landed = tip('main');
    const { push } = await fixOf('j_0000000000000000000001', branch);
    const result = await push(refs =>
      hidden
        ? refs.replace(`ref: refs/heads/main\trefs/heads/${branch}\n`, '')
        : refs
    );
    assert.equal(tip('main'), landed);
    assert.equal(result.pushed, hidden, result.error ?? '');
    if (hidden) {
      assert.equal(tip(String(result.branch)), result.commit);
    } else {
      assert.match(result.error ?? '', /symbolic remote branch/);
    }
  });
}
