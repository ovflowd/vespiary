import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { it } from 'node:test';

import { VespiaryError } from '#core/errors.mjs';
import { jobBranchOwner } from '#git/branches/ownership.mjs';
import { scrubText } from '#services/logs/redaction.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';
import { createTestServices } from '#test/services.mjs';

import { git as run, gitEnvironmentFrom } from '../git.mjs';
import {
  publish,
  publishFinalCommit,
  repositoryIdentity,
  publishRound,
} from '../publish.mjs';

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
