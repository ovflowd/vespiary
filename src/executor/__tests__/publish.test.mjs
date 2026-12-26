import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { it } from 'node:test';

import { VespiaryError } from '#core/errors.mjs';
import { scrubText } from '#services/logs/redaction.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';

import { git as run, gitEnvironmentFrom } from '../git.mjs';
import {
  publish,
  publishFinalCommit,
  repositoryIdentity,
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
