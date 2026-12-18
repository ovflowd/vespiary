import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { createPaths } from '#core/paths.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';

import { PermanentJobError } from '../errors.mjs';
import { gitEnv } from '../git.mjs';
import { publish, repositoryIdentity } from '../publish.mjs';
import { createWorkspaceManager } from '../workspace.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { Job, Project } from '#services/types.d.ts' */

/**
 * @param {TestContext} t
 */
async function setup(t) {
  const source = await createSourceRepo();
  const home = await mkdtemp(join(tmpdir(), 'vespiary-ws-'));
  t.after(async () => {
    await rm(source, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });
  const manager = createWorkspaceManager({
    paths: createPaths(home),
    env: gitEnv({
      PATH: process.env.PATH ?? '',
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
    }),
    log: createLogger({ level: 'silent' }),
  });
  return { source, manager };
}

/**
 * @param {string} id
 * @param {Partial<Job>} [fields]
 * @returns {Job}
 */
const job = (id, fields = {}) =>
  /** @type {Job} */ ({
    id,
    mode: 'rw',
    branch: null,
    baseRef: null,
    ...fields,
  });

/**
 * @param {string} source
 * @returns {Project}
 */
const project = source =>
  /** @type {Project} */ ({
    id: 'p_demo',
    name: 'demo',
    sourceKind: 'path',
    source,
  });

describe('job workspaces', () => {
  it('runs a project that is a folder inside a repository in that folder of the worktree', async t => {
    const { source, manager } = await setup(t);
    await mkdir(join(source, 'pkg'));
    await writeFile(join(source, 'pkg', 'index.js'), 'export {};\n');
    git(source, ['add', 'pkg']);
    git(source, ['commit', '--quiet', '-m', 'pkg']);

    const workspace = await manager.prepare(
      job('j_sub1'),
      project(join(source, 'pkg'))
    );
    assert.equal(workspace.cwd, join(workspace.root, 'pkg'));
    assert.equal(workspace.repoDir, source);
    assert.equal(workspace.branch, 'vespiary/j_sub1');
  });

  it("runs a job's step before its worktree under the project lock", async t => {
    const { source, manager } = await setup(t);
    /** @type {string[]} */
    const order = [];
    const { promise: held, resolve: release } = Promise.withResolvers();
    const first = manager.prepare(
      job('j_lock1', { mode: 'ro' }),
      project(source),
      {},
      async () => {
        order.push('first before');
        await held;
        order.push('first done');
      }
    );
    const second = manager.prepare(
      job('j_lock2', { mode: 'ro' }),
      project(source),
      {},
      async () => {
        order.push('second before');
      }
    );

    await new Promise(resolve => setTimeout(resolve, 20));
    release(undefined);
    await Promise.all([first, second]);
    assert.deepEqual(order, ['first before', 'first done', 'second before']);
  });

  it('treats an untracked folder inside a repository as a plain folder', async t => {
    const { source, manager } = await setup(t);
    await mkdir(join(source, 'scratch'));
    const folder = join(source, 'scratch');
    const ro = await manager.prepare(
      job('j_plain1', { mode: 'ro' }),
      project(folder)
    );
    assert.equal(ro.cwd, folder);
    assert.equal(ro.isGit, false);
    await assert.rejects(
      manager.prepare(job('j_plain2'), project(folder)),
      PermanentJobError
    );
  });

  it('picks another job branch when a `vespiary` branch blocks the default one', async t => {
    const { source, manager } = await setup(t);
    git(source, ['branch', 'vespiary']);
    const workspace = await manager.prepare(job('j_branch1'), project(source));
    assert.equal(workspace.branch, 'vespiary-j_branch1');
    await assert.rejects(
      manager.prepare(
        job('j_branch2', { branch: 'vespiary/mine' }),
        project(source)
      ),
      PermanentJobError
    );
  });
});

it('rejects default, protected and diverged job destinations', async t => {
  const { source } = await setup(t);
  const local = await createSourceRepo();
  t.after(() => rm(local, { recursive: true, force: true }));
  git(local, ['remote', 'add', 'origin', source]);
  git(source, ['commit', '--allow-empty', '-m', 'remote only']);
  git(source, ['branch', 'vespiary/j_existing']);
  const options = { cwd: local, env: gitEnv(process.env) };
  const target = project(local);
  const identity = await repositoryIdentity(target, options);
  assert.ok(identity);
  const input = {
    project: target,
    identity,
    options,
    env: options.env,
    id: 'j_existing',
    commit: git(local, ['rev-parse', 'HEAD']),
  };
  for (const branch of [
    'main',
    'release',
    'vespiary/another',
    'vespiary/j_existing',
  ]) {
    await assert.rejects(publish({ ...input, branch }), /push refused/);
  }
  git(source, ['symbolic-ref', 'HEAD', 'refs/heads/vespiary/j_existing']);
  await assert.rejects(
    publish({ ...input, branch: 'vespiary/j_existing' }),
    /default/
  );
});

it('binds a job to one repository even when the project and clone both change', async t => {
  const { source } = await setup(t);
  const local = await createSourceRepo();
  t.after(() => rm(local, { recursive: true, force: true }));
  git(local, ['remote', 'add', 'origin', source]);
  const options = { cwd: local, env: gitEnv(process.env) };
  /** @type {Project} */
  const original = { ...project(source), sourceKind: 'git' };
  const identity = await repositoryIdentity(original, options);
  assert.ok(identity);
  git(local, ['remote', 'set-url', 'origin', local]);
  const input = {
    project: { ...original, source: local },
    identity,
    options,
    env: options.env,
    id: 'j_demo',
    branch: 'vespiary/j_demo',
    commit: git(local, ['rev-parse', 'HEAD']),
  };
  await assert.rejects(publish(input), /changed/);
  await assert.rejects(publish({ ...input, identity: null }), /missing/);
  const path = project(local);
  const before = await repositoryIdentity(path, options);
  git(local, ['remote', 'set-url', '--add', '--push', 'origin', local]);
  git(local, ['remote', 'set-url', '--add', '--push', 'origin', source]);
  await assert.rejects(
    publish({ ...input, project: path, identity: before }),
    /ambiguous/
  );
});
