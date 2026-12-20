import assert from 'node:assert/strict';
import { writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';
import { createTestServices } from '#test/services.mjs';

import { gitEnv } from '../git.mjs';
import { repositoryIdentity } from '../publish.mjs';
import { createWorkspaceManager } from '../workspace.mjs';

/** @import {Job,Project} from '#services/types.d.ts' */

it('publishes the pinned continuation to the work branch while retaining the original checkout', async t => {
  await using services = await createTestServices();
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
  const manager = createWorkspaceManager({
    paths: services.paths,
    env,
    log: createLogger({ level: 'silent' }),
  });
  const project = /** @type {Project} */ ({
    id: 'p_demo',
    name: 'demo',
    sourceKind: 'path',
    source,
  });
  const branch = 'vespiary/j_root';
  const root = /** @type {Job} */ ({
    id: 'j_root',
    mode: 'rw',
    branch,
    baseRef: 'main',
    title: 'work',
    metadata: {},
  });
  const first = await manager.prepare(root, project);
  git(first.cwd, ['commit', '--allow-empty', '-m', 'work']);
  git(first.cwd, ['push', 'origin', branch]);
  const fixCommit = git(first.cwd, ['rev-parse', 'HEAD']);
  const fix = {
    ...root,
    id: 'j_fix',
    createdBy: 'review-autopilot',
    autopilot: { root: root.id, status: null },
    metadata: { fixBranch: branch, fixOf: root.id, fixCommit },
  };
  const workspace = await manager.prepare(fix, project);
  assert.equal(workspace.branch, branch);
  assert.equal(git(workspace.cwd, ['rev-parse', 'HEAD']), fixCommit);
  const retry = await manager.prepare(fix, project);
  assert.equal(retry.created, false);
  workspace.repositoryIdentity = await repositoryIdentity(project, {
    cwd: workspace.root,
    env,
  });
  await writeFile(join(workspace.cwd, 'new'), 'fix');
  const result = await manager.finalize({
    workspace,
    job: fix,
    project,
    branchRules: [],
    push: true,
    gitUser: { name: 'Bot', email: null },
    signing: null,
    pushEnv: env,
  });
  assert.equal(result.pushed, true, result.error ?? '');
  assert.notEqual(result.commit, fixCommit);
  assert.equal(git(bare, ['rev-parse', branch]), result.commit);
  assert.equal(git(first.cwd, ['rev-parse', 'HEAD']), fixCommit);
});
