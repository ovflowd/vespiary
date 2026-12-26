/** @import { Workspace } from '../workspace-types.d.ts' */

import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { createLogger } from '#core/logger.mjs';
import { createPaths } from '#core/paths.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';
import { sandboxProblem } from '#test/git-jail.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { dropJail, useJail } from '../git-jail/index.mjs';
import { gitEnv } from '../git.mjs';
import { publish, repositoryIdentity } from '../publish.mjs';
import { createWorkspaceManager } from '../workspace.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { Job, Project } from '#services/types.d.ts' */

/**
 * A project whose first job has a commit of its own in the shared clone.
 *
 * @param {TestContext} t - Test
 * @param {boolean} [isolated] - Whether jobs have a user of their own
 * @returns {Promise<{ host: string; project: Project; env: Record<string, string>; prepare: (id: string, fields?: Partial<Job>) => Promise<Workspace>; cwd: string; } | null>}
 */
async function site(t, isolated = false) {
  const host = await createSourceRepo();
  t.after(() => rm(host, { recursive: true }));
  const home = await tempDirectory('vespiary-ids-');
  t.after(() => home[Symbol.asyncDispose]());
  const paths = createPaths(home.path);
  if (isolated) {
    const problem = await sandboxProblem(paths);
    if (problem) {
      t.skip(problem);
      return null;
    }
    useJail(paths);
    t.after(() => dropJail(paths));
  }
  const env = gitEnv({
    PATH: process.env.PATH,
    HOME: home.path,
    GIT_CONFIG_NOSYSTEM: '1',
  });
  const manager = createWorkspaceManager({
    paths,
    env,
    log: createLogger({ level: 'silent' }),
    isolated,
  });
  const project = /** @type {Project} */ ({
    id: 'p_site',
    name: 'site',
    sourceKind: 'git',
    source: pathToFileURL(host).href,
    defaultBranch: 'main',
  });
  /** @param {string} id - Job
   * @param {Partial<Job>} [fields] - More of it
   * @returns {Promise<Workspace>}
   */
  const prepare = (id, fields) =>
    manager.prepare(
      /** @type {Job} */ ({
        id,
        mode: 'rw',
        branch: null,
        baseRef: null,
        metadata: {},
        ...fields,
      }),
      project
    );
  const { cwd } = await prepare('j_first');
  git(cwd, ['commit', '--allow-empty', '-qm', 'work of the first job']);

  return { host, project, env, prepare, cwd };
}

for (const isolated of [false, true]) {
  for (const kinds of [['tags'], ['heads'], ['tags', 'heads']]) {
    it(`starts a job at the commit, whatever else has its id for a name: ${kinds.join(' and ')}${isolated ? ', with an agent user' : ''}`, async t => {
      const project = await site(t, isolated);
      if (!project) {
        return;
      }
      const { host, prepare, cwd } = project;
      const tip = git(host, ['rev-parse', 'main']);
      for (const kind of kinds) {
        git(cwd, ['update-ref', `refs/${kind}/${tip}`, 'HEAD']);
      }
      for (const mode of /** @type {const} */ (['rw', 'ro'])) {
        const next = await prepare(`j_${mode}`, { mode });
        assert.equal(next.baseCommit, tip);
        assert.equal(git(next.cwd, ['rev-parse', 'HEAD']), tip);
      }
    });
  }
}

it('pushes the commit, whatever else has its id for a name', async t => {
  const source = await site(t);
  assert.ok(source);
  const { host, project, env, cwd } = source;
  const options = { cwd, env };
  const identity = await repositoryIdentity(project, options);
  const id = 'j_0123456789012345678901';
  const branch = `vespiary/${id}`;
  // A new branch on the host, then one that is there.
  for (const created of [true, false]) {
    git(cwd, ['commit', '--allow-empty', '-qm', 'more']);
    const commit = git(cwd, ['rev-parse', 'HEAD']);
    for (const kind of ['tags', 'heads']) {
      git(cwd, ['update-ref', `refs/${kind}/${commit}`, 'HEAD~1']);
    }
    const input = { id, branch, project, options, env, identity, commit };
    const made = await publish(input);
    assert.equal(made, created);
    assert.equal(git(host, ['rev-parse', `refs/heads/${branch}`]), commit);
  }
});
