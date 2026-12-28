import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { it } from 'node:test';

import { VespiaryError } from '#core/errors.mjs';
import { jobBranchOwner } from '#git/branches/ownership.mjs';
import { assertCandidate } from '#git/queue/reviewed-range.mjs';
import { scrubText } from '#services/logs/redaction.mjs';
import {
  cleanupExecutors,
  createExecutorHarness,
  waitForState,
  createSourceRepo,
  git,
} from '#test/executor.mjs';
import { createTestServices } from '#test/services.mjs';

import { git as run, gitEnvironmentFrom } from '../git.mjs';
import {
  publish,
  publishFinalCommit,
  repositoryIdentity,
  publishRound,
} from '../publish.mjs';
import { pushJob } from '../push-job.mjs';

/** @import {TestContext} from 'node:test' */
/**
 * @param {TestContext} t - Cleanup scope
 * @returns {Promise<string>} Local repository
 */
const repo = async t => {
  const cwd = await createSourceRepo();
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
};

/**
 * Returns publication input and its remote.
 * @param {TestContext} t - Cleanup scope
 * @returns {Promise<{ remote: string; input: { id: string; branch: string; project: { sourceKind: 'git'; source: string; defaultBranch: string; }; options: { cwd: string; env: Record<string, string>; }; env: Record<string, string>; identity: string; commit: string; }; }>}
 */
const fixture = async t => {
  const remote = await repo(t);
  const cwd = await repo(t);
  // The job must have its own tip even when both fixtures start in the same second.
  git(cwd, ['commit', '--allow-empty', '-m', 'job work']);
  const source = `file://${remote}`;
  git(cwd, ['remote', 'add', 'origin', source]);
  git(cwd, ['remote', 'set-url', '--push', 'origin', source]);
  const project = {
    sourceKind: /** @type {const} */ ('git'),
    source,
    defaultBranch: 'main',
  };
  const env = gitEnvironmentFrom(process.env);
  const options = { cwd, env };
  const identity = await repositoryIdentity(project, options);
  assert.ok(identity);
  const id = 'j_0123456789012345678901';
  return {
    remote,
    input: {
      id,
      branch: `vespiary/${id}`,
      project,
      options,
      env,
      identity,
      commit: git(cwd, ['rev-parse', 'HEAD']),
    },
  };
};

it('refuses a literal push URL rewritten despite an explicit origin pushurl', async t => {
  const { remote, input } = await fixture(t);
  const other = await repo(t);
  git(input.options.cwd, [
    'config',
    `url.file://${other}.pushInsteadOf`,
    input.project.source,
  ]);
  await assert.rejects(publish(input), /repository/);
  for (const path of [remote, other]) {
    assert.equal(git(path, ['branch', '--list', input.branch]), '');
  }
});

it('scrubs Git token headers from saved diagnostics', () => {
  for (const header of [
    'PRIVATE-TOKEN',
    'JOB-TOKEN',
    'X-Auth-Token',
    'X-API-Key',
  ]) {
    assert.doesNotMatch(scrubText(`remote: ${header}: leaked`), /leaked/);
  }
});

it('publishes recorded fix branches and retries identical and descendant commits', async t => {
  const { remote, input } = await fixture(t);
  const branch = `${input.branch}-r1`;
  const fix = {
    ...input,
    id: 'j_1123456789012345678901',
    branch,
    recordedBranch: branch,
  };
  await assert.rejects(
    publish({ ...fix, recordedBranch: input.branch }),
    /non-job/
  );
  await publish(fix);
  await publish(input);
  await publish(input);
  const { cwd } = input.options;
  git(cwd, ['commit', '--allow-empty', '-m', 'next']);
  const commit = git(cwd, ['rev-parse', 'HEAD']);
  await publish({ ...input, commit });
  assert.equal(git(remote, ['rev-parse', input.branch]), commit);
  await assert.rejects(publish(input), /fast-forward/);
});

it('repeats a push after a network error that quotes the server', async t => {
  const { remote, input } = await fixture(t);
  let pushes = 0;
  const context = {
    /** @type {typeof run} */
    run: async (args, options) => {
      if (args.includes('push')) {
        pushes += 1;
        if (pushes === 1) {
          throw new VespiaryError(
            'E_INTERNAL',
            'git transport failed: network error: Internal Server Error'
          );
        }
      }
      return run(args, options);
    },
  };
  await publishFinalCommit({ ...input, context }, true);
  assert.equal(pushes, 2);
  assert.equal(git(remote, ['rev-parse', input.branch]), input.commit);
});

it('publishes only matching recorded custom names under current protections', async t => {
  const { input, remote } = await fixture(t);
  const branch = 'feat/ui-tabs';
  const project = { ...input.project, jobBranchPatterns: ['feat/ui-*'] };
  const named = {
    ...input,
    project,
    branch,
    recordedBranch: branch,
    branchRules: [],
  };
  for (const change of [
    { project: input.project },
    { project: { ...project, jobBranchPatterns: [] } },
    { project: { ...project, defaultBranch: null } },
    { project: { ...project, defaultBranch: branch } },
    { recordedBranch: 'feat/ui-other' },
    { branchRules: undefined },
    { project: { ...project, jobBranchPatterns: ['feat/UI-*'] } },
    { project: { ...project, jobBranchPatterns: ['feat/ui'] } },
    { project: { ...project, jobBranchPatterns: ['feat/*', '*'] } },
  ]) {
    await assert.rejects(publish({ ...named, ...change }), /non-job/);
  }
  await assert.rejects(
    publish({ ...named, branchRules: ['FEAT/*'] }),
    /protected/
  );
  for (const name of [
    'main',
    'MASTER',
    'release/v1',
    'vespiary/another',
    'vespiary-other',
    'origin/topic',
    'refs/heads/topic',
  ]) {
    await assert.rejects(
      publish({
        ...named,
        branch: name,
        recordedBranch: name,
        project: { ...project, jobBranchPatterns: [`${name[0]}*`] },
      }),
      /protected|non-job/
    );
  }
  git(remote, ['branch', branch]);
  await assert.rejects(publish(named), /shares a protected/);
  git(remote, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
  await assert.rejects(publish(named), /default remote/);
});

it('requires a receipt for the job, project, repository, branch and exact previous tip', async t => {
  await using test = await createTestServices();
  const { input, remote } = await fixture(t);
  const { kv } = test.services;
  const branch = 'feat/ui-tabs';
  const project = { ...input.project, jobBranchPatterns: [branch, 'fix/*'] };
  const owner = jobBranchOwner(kv, 'demo', input.id);
  const named = {
    ...input,
    project,
    branch,
    recordedBranch: branch,
    branchRules: [],
    owner,
  };
  const created = await publish(named);
  assert.equal(created, true);
  const retried = await publish(named);
  assert.equal(retried, false);
  for (const other of [
    undefined,
    jobBranchOwner(kv, 'demo', 'other'),
    jobBranchOwner(kv, 'other', input.id),
  ]) {
    await assert.rejects(publish({ ...named, owner: other }), /own/);
  }
  const otherRepo = jobBranchOwner(kv, 'demo', input.id);
  await assert.rejects(
    otherRepo('different repository', branch, input.commit),
    /own/
  );
  const { cwd } = input.options;
  git(cwd, ['commit', '--allow-empty', '-m', 'second']);
  const commit = git(cwd, ['rev-parse', 'HEAD']);
  git(remote, ['branch', 'fix/other', branch]);
  await assert.rejects(
    publish({
      ...named,
      branch: 'fix/other',
      recordedBranch: 'fix/other',
      commit,
    }),
    /own/
  );
  await publish({ ...named, commit });
  assert.equal(git(remote, ['rev-parse', branch]), commit);
  await assert.rejects(publish(named), /fast-forward/);
  git(remote, ['branch', '-f', branch, input.commit]);
  await assert.rejects(publish({ ...named, commit }), /own/);
  git(remote, ['branch', '-f', branch, commit]);
  await assert.rejects(publish({ ...named, commit }), /own/);
});

it('does not adopt a custom branch created between discovery and receive-pack', async t => {
  await using test = await createTestServices();
  const { input, remote } = await fixture(t);
  const branch = 'feat/race';
  const named = {
    ...input,
    project: { ...input.project, jobBranchPatterns: ['feat/*'] },
    branch,
    recordedBranch: branch,
    branchRules: [],
    owner: jobBranchOwner(test.services.kv, 'demo', input.id),
  };
  await publish(input);
  const context = {
    /** @type {typeof run} */
    run: async (args, options) => {
      if (args.includes('push')) {
        git(remote, ['branch', branch, input.commit]);
      }
      return run(args, options);
    },
  };
  await assert.rejects(publish({ ...named, context }), /refused|failed/);
  await assert.rejects(publish(named), /own/);
});

it("sends a fix of another job's custom branch to a branch of its own", async t => {
  await using test = await createTestServices();
  const { input, remote } = await fixture(t);
  const { kv } = test.services;
  const branch = 'feat/ui-tabs';
  const named = {
    ...input,
    project: { ...input.project, jobBranchPatterns: ['feat/*'] },
    branch,
    recordedBranch: branch,
    branchRules: [],
    owner: jobBranchOwner(kv, 'demo', input.id),
  };
  await publish(named);
  const { cwd } = input.options;
  git(cwd, ['commit', '--allow-empty', '-m', 'fix']);
  const commit = git(cwd, ['rev-parse', 'HEAD']);
  const fixId = `j_${'b'.repeat(22)}`;
  const published = await publishRound(
    { ...named, commit, owner: jobBranchOwner(kv, 'demo', fixId) },
    fixId
  );
  assert.equal(published.branch, `vespiary/${fixId}-r1`);
  assert.equal(git(remote, ['rev-parse', published.branch]), commit);
  assert.equal(git(remote, ['rev-parse', branch]), input.commit);
});

/** @import {Services} from '#services/types.d.ts' */
/** Connect a person with multiple confirmed addresses.
 * @param {Services} services - Test store
 * @returns {Promise<string>} Alice's id */
async function connectAlice(services) {
  const { id } = await services.people.create({
    name: 'Alice',
    roles: ['owner'],
  });
  const mine = services.git.of(id);
  const account = await mine.createAccount({
    label: 'work',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    secret: 'fake-login',
  });
  await mine.recordAccountCheck(account.id, {
    check: { status: 'ok', at: 1, detail: 'ok' },
    emails: [
      'alice@example.org',
      'other@example.org',
      '34+alice@users.noreply.github.com',
    ],
  });
  return id;
}

for (const [role, email] of [
  ['author', 'OTHER@EXAMPLE.ORG'],
  ['committer', '34+someone+else@users.noreply.github.com'],
  ['Co-authored-by', 'ALICE@users.noreply.github.com'],
  ['Signed-off-by', 'Alice@example.org'],
]) {
  it(`blocks a connected ${role} even below a follow-up`, async t => {
    await using db = await createTestServices();
    const { services } = db;
    const alice = await connectAlice(services);
    const bob = await services.people.create({
      name: 'Bob',
      roles: ['member'],
    });
    const { remote, input } = await fixture(t);
    const { cwd } = input.options;
    const name = `Somebody <${email}>`;
    git(cwd, [
      '-c',
      `user.email=${role === 'committer' ? email : 'bob@example.org'}`,
      'commit',
      '--allow-empty',
      '--author',
      role === 'author' ? name : 'Bob <bob@example.org>',
      '-m',
      'work',
      '-m',
      role.includes('-') ? `${role.toUpperCase()}: ${name}` : 'body',
    ]);
    git(cwd, ['branch', 'fake-host-tip']);
    git(cwd, ['commit', '--allow-empty', '-m', 'follow-up']);
    const commit = git(cwd, ['rev-parse', 'HEAD']);
    const names = {
      services,
      job: {
        id: input.id,
        parentId: null,
        createdBy: `person:${bob.id}`,
        metadata: {},
      },
    };
    const target = { ...input, commit, names };
    await assert.rejects(publish(target), /Not pushed:.*Alice/);
    assert.equal(git(remote, ['branch', '--list', input.branch]), '');
    names.job.createdBy = `person:${alice}`;
    if (role === 'Signed-off-by') {
      await assert.rejects(publish(target), /Signed-off-by/);
    } else {
      await publish(target);
    }
  });
}

it('only exempts the live host history and the project profile', async t => {
  await using db = await createTestServices();
  const { services } = db;
  await connectAlice(services);
  const { remote, input } = await fixture(t);
  const { cwd } = input.options;
  git(remote, ['switch', '-qc', 'alice']);
  git(remote, [
    'commit',
    '--allow-empty',
    '--author',
    'Alice <alice@example.org>',
    '-m',
    'shared',
  ]);
  git(cwd, ['fetch', '-q', 'origin', 'alice']);
  git(remote, ['commit', '--allow-empty', '-m', 'advanced']);
  git(cwd, [
    'merge',
    '--allow-unrelated-histories',
    '--no-ff',
    '-m',
    'merge',
    'FETCH_HEAD',
  ]);
  git(cwd, [
    'commit',
    '--allow-empty',
    '--author',
    'Alice <other@example.org>',
    '-m',
    'work',
  ]);
  await services.settings.update('executor', {
    gitUser: { name: 'Alice', email: 'other@example.org' },
  });
  const names = { services, identity: { email: 'other@example.org' } };
  const target = { ...input, commit: git(cwd, ['rev-parse', 'HEAD']), names };
  await assert.rejects(publish({ ...target, names: { services } }), /Alice/);
  await publish(target);
});

it('limits agent attribution to an unshared requester', async t => {
  await using db = await createTestServices();
  const { services } = db;
  const alice = await connectAlice(services);
  const { input } = await fixture(t);
  const { cwd } = input.options;
  git(cwd, [
    'commit',
    '--allow-empty',
    '--author',
    'Alice <alice@example.org>',
    '-m',
    'work',
  ]);
  const names = {
    services,
    job: {
      id: input.id,
      parentId: null,
      createdBy: 'token:orchestrator',
      requesterPersonId: alice,
      metadata: {},
    },
  };
  const target = { ...input, names, commit: git(cwd, ['rev-parse', 'HEAD']) };
  const request = await services.requests.post({
    title: 'request',
    source: 'mcp',
    text: 'hello',
    fromLabel: 'client',
  });
  await assert.rejects(publish(target), /Alice/);
  await services.requests.close(request.id, { by: 'test' });
  await assert.rejects(publish(target), /Alice/);
  db.clock.advance(86_400_001);
  await publish(target);
  await services.people.create({ name: 'Bob', roles: ['member'] });
  git(cwd, [
    'commit',
    '--allow-empty',
    '--author',
    'Alice <alice@example.org>',
    '-m',
    'new',
  ]);
  await assert.rejects(
    publish({ ...target, commit: git(cwd, ['rev-parse', 'HEAD']) }),
    /Alice/
  );
});

for (const method of ['keep', 'squash', 'rebase']) {
  it(`checks new identities on a ${method} candidate`, async t => {
    await using db = await createTestServices();
    const { services } = db;
    await connectAlice(services);
    const {
      input: { options },
    } = await fixture(t);
    const { cwd } = options;
    const expected = git(cwd, ['rev-parse', 'HEAD^']);
    const reviewed = git(cwd, ['rev-parse', 'HEAD']);
    const tree = git(cwd, ['rev-parse', 'HEAD^{tree}']);
    const head = git(cwd, [
      '-c',
      'user.email=alice@example.org',
      'commit-tree',
      tree,
      '-p',
      expected,
      ...(method === 'keep' ? ['-p', reviewed] : []),
      '-m',
      'job work',
    ]);
    await assert.rejects(
      assertCandidate(
        options,
        { expected, reviewed, reviewedBase: expected, head, method },
        { services }
      ),
      /Alice/
    );
  });
}

it('keeps refused work saved through review recovery and Push', async t => {
  const h = await createExecutorHarness();
  const executor = h.executor();
  cleanupExecutors(t, h, executor);
  const remote = await repo(t);
  const { services } = h;
  await connectAlice(services);
  await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: `file://${remote}`,
    pushBranches: true,
    setupCommand:
      "echo work > work; git add work; git -c user.name=Bob -c user.email=bob@example.org commit --author='Alice <alice@example.org>' -m work",
  });
  const { id } = await services.queue.enqueue(
    { project: 'demo', title: 'work', prompt: 'work', provider: 'claude' },
    { by: 'test' }
  );
  await executor.start();
  const done = await waitForState(services, id, [
    'succeeded',
    'failed',
    'parked',
  ]);
  assert.equal(done.state, 'succeeded', done.error ?? '');
  assert.match(done.pushError ?? '', /Alice/);
  assert.ok(done.metadata.commit);
  await services.reviews.tick();
  h.clock.advance(300000);
  let attempts = 0;
  await services.reviews.recoverPushes(h.nodeId, job => {
    attempts++;
    return pushJob(h.ctx, job);
  });
  assert.equal(attempts, 1);
  await assert.rejects(pushJob(h.ctx, id), /Alice/);
  assert.equal(git(remote, ['branch', '--list', `vespiary/${id}`]), '');
});

it('uses the recorded origin of an agent split or follow-up only while unshared', async t => {
  await using db = await createTestServices();
  const { services } = db;
  const alice = await connectAlice(services);
  const { input } = await fixture(t);
  await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: input.project.source,
  });
  const work = { project: 'demo', title: 'work', prompt: 'work' };
  const parent = await services.queue.enqueue(work, { by: `person:${alice}` });
  const { cwd } = input.options;
  for (const [by, link] of /** @type {const} */ ([
    [`job:${parent.id}`, { followUpOf: parent.id }],
    ['token:orchestrator', { parent: parent.id }],
    ['token:orchestrator', { followUpOf: parent.id }],
  ])) {
    git(cwd, [
      'commit',
      '--allow-empty',
      '--author',
      'Alice <alice@example.org>',
      '-m',
      'work',
    ]);
    const commit = git(cwd, ['rev-parse', 'HEAD']);
    const job = await services.queue.enqueue({ ...work, ...link }, { by });
    const target = {
      ...input,
      commit,
      names: { services, job },
      id: job.id,
      branch: `vespiary/${job.id}`,
    };
    const request = await services.requests.post({
      title: 'request',
      source: 'mcp',
      text: 'hello',
      fromLabel: 'client',
    });
    await assert.rejects(publish(target), /Alice/);
    await services.requests.close(request.id, { by: 'test' });
    db.clock.advance(86_400_001);
    await publish(target);
  }
});
