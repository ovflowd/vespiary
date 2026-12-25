import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { it } from 'node:test';

import { createSourceRepo, git } from '#test/executor.mjs';

import { gitEnv } from '../git.mjs';
import { publish, repositoryIdentity } from '../publish.mjs';
import { project, setup } from './workspace-fixture.mjs';

/** @import { Project } from '#services/types.d.ts' */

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
