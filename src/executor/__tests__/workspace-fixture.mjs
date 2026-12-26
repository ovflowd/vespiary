/** @import { WorkspaceManager, Workspace } from '../workspace-types.d.ts' */
/** @import { Paths } from '#core/types.d.ts' */
/** @import { Logger } from 'pino' */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createLogger } from '#core/logger.mjs';
import { createPaths } from '#core/paths.mjs';
import { createSourceRepo } from '#test/executor.mjs';
import { useTestJail } from '#test/git-jail.mjs';

import { dropJail } from '../git-jail/index.mjs';
import { gitEnv } from '../git.mjs';
import { repositoryIdentity } from '../publish.mjs';
import { createWorkspaceManager } from '../workspace.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { Job, Project } from '#services/types.d.ts' */

/**
 * @param {TestContext} t
 * @param {boolean} [isolated] - Run Git in the test jail
 * @returns {Promise<{ source: string; manager: WorkspaceManager; deps: { paths: Paths; env: Record<string, string>; log: Logger; }; preparePush: (task: Job) => Promise<Workspace>; }>}
 */
async function setup(t, isolated = false) {
  const source = await createSourceRepo();
  const home = await mkdtemp(join(tmpdir(), 'vespiary-ws-'));
  t.after(async () => {
    await rm(source, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });
  const deps = {
    paths: createPaths(home),
    env: gitEnv({
      PATH: process.env.PATH ?? '',
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
    }),
    log: createLogger({ level: 'silent' }),
  };
  if (isolated) {
    await useTestJail(deps.paths);
    t.after(() => dropJail(deps.paths));
  }
  const manager = createWorkspaceManager({ ...deps, isolated });
  /**
   * @param {Job} task - Job with a repository recorded before execution
   * @returns {Promise<Workspace>}
   */
  const preparePush = async task => {
    const target = project(source);
    const workspace = await manager.prepare(task, target);
    workspace.repositoryIdentity = await repositoryIdentity(target, {
      cwd: workspace.root,
      env: deps.env,
    });
    return workspace;
  };
  return { source, manager, deps, preparePush };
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

const completion = {
  push: false,
  gitUser: { name: 'Test', email: null },
  signing: null,
  pushEnv: {},
};

export { completion, job, project, setup };
