import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { createExecutorHarness } from '#test/executor.mjs';

import { setupSpec } from '../launch-files.mjs';

/** @import { ExecutorRuntime, Workspace } from '../types.d.ts' */
/** @import { Job } from '#services/types.d.ts' */

it('skips npm by default and for all file snapshots even with opt-in', async t => {
  const h = await createExecutorHarness();
  t.after(() => h.cleanup());
  const cwd = h.paths.worktree('local', 'j_review');
  await mkdir(cwd, { recursive: true });
  await writeFile(join(cwd, 'package-lock.json'), '{}');
  const project = await h.services.projects.create({
    name: 'local',
    sourceKind: 'path',
    source: cwd,
  });
  const runtime = /** @type {ExecutorRuntime} */ ({
    paths: h.paths,
    baseEnv: {},
  });
  const job = /** @type {Job} */ ({
    id: 'j_review',
    kind: 'review',
    mode: 'ro',
  });
  const workspace = /** @type {Workspace} */ ({
    cwd,
    root: cwd,
    isGit: true,
    created: true,
  });
  const disabled = await setupSpec(runtime, { job, project, workspace });
  assert.equal(disabled, null);
  const enabled = await h.services.projects.update(project.id, {
    reviewInstall: true,
  });
  assert.equal(enabled.reviewInstall, true);
  for (const sourceKind of /** @type {const} */ (['scp', 'sftp', 'smb'])) {
    const result = await setupSpec(runtime, {
      job,
      project: { ...enabled, sourceKind },
      workspace,
    });
    assert.equal(result, null);
  }
  await symlink(cwd, join(cwd, 'linked'));
  await assert.rejects(
    setupSpec(runtime, {
      job,
      project: enabled,
      workspace: { ...workspace, cwd: join(cwd, 'linked') },
    }),
    /unsafe/
  );
});
