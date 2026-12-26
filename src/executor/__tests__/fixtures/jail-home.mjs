/** @import { Paths, CommandResult } from '#core/types.d.ts' */
/** @import { Logger } from 'pino' */
/** @import { WorkspaceManager } from '#executor/types.d.ts' */
/** @import { JanitorReport } from '#janitor/types.d.ts' */

import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createLogger } from '#core/logger.mjs';
import { createPaths } from '#core/paths.mjs';
import { dropJail } from '#executor/git-jail/index.mjs';
import { gitEnv, runGit } from '#executor/git.mjs';
import { repositoryIdentity } from '#executor/publish.mjs';
import { pinnedEnv } from '#executor/workspace-context.mjs';
import { createWorkspaceManager } from '#executor/workspace.mjs';
import { createCommandRunner, runJanitor } from '#janitor/janitor.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';
import { sandboxProblem, useTestJail } from '#test/git-jail.mjs';
import { createTestServices } from '#test/services.mjs';

/** @import {Workspace} from '#executor/types.d.ts' */
/** @import { TestContext } from 'node:test' */
/** @import { Job, Project } from '#services/types.d.ts' */

/** Files of the daemon's user, with the same made-up text in each. */
export const SECRET = 'made-up secret of the daemon';
const PRIVATE = [
  'master.key',
  'vespiary.db',
  'config.yaml',
  'accounts/login',
  'git/key-1/key',
  '.ssh/id_ed25519',
  '.config/gh/hosts.yml',
  'jobs/j_other/prompt.md',
  'repos/other/.git/config',
  'worktrees/other/j_other/file',
];

/**
 * Whether this Git knows `:(optional)` in front of a file, as 2.52 and later do.
 * It has no value then for one that is not there.
 *
 * @returns {boolean} False for a Git that takes it for a part of the name
 */
export const knowsOptional = () => {
  const args = ['-c', 'a.b=:(optional)/none', 'config', '--type=path'];
  return spawnSync('git', [...args, '--get', 'a.b'], { cwd: '/' }).status === 1;
};

/**
 * @param {string} id - Job
 * @param {Partial<Job>} [fields] - More of it
 * @returns {Job} A job
 */
export const jailJob = (id, fields = {}) =>
  /** @type {Job} */ (
    /** @type {unknown} */ ({
      id,
      title: id,
      provider: 'claude',
      mode: 'rw',
      branch: null,
      baseRef: null,
      metadata: {},
      ...fields,
    })
  );

/**
 * A home with files that only the daemon may see, and workspaces of a Git
 * project in it whose jobs have a user of their own.
 *
 * @param {TestContext} t - Cleanup
 * @param {{ isolated?: boolean, sandbox?: boolean, env?: Record<string, string> }} [options]
 * - Without the jail for comparison, whether the test needs a real sandbox, and
 * more of the daemon's environment
 * @returns {Promise<{ home: string; root: string; paths: Paths; deps: { paths: Paths; env: Record<string, string>; log: Logger; isolated: boolean; }; project: Project; manager: WorkspaceManager; prepare: (id: string, fields?: Partial<Job>, auth?: Record<string, string>) => Promise<Workspace>; } | null>}
 */
export const jailHome = async (t, options = {}) => {
  const { isolated = true, sandbox = true, env = {} } = options;
  const home = await mkdtemp(join(tmpdir(), 'vsp-jail-'));
  const root = await createSourceRepo();
  // Jobs push to it while it has a branch checked out.
  git(root, ['config', 'receive.denyCurrentBranch', 'ignore']);
  const paths = createPaths(home);
  t.after(async () => {
    dropJail(paths);
    for (const dir of [home, root]) {
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const missing = await sandboxProblem(paths);
  if (sandbox && missing) {
    t.skip(missing);
    return null;
  }
  for (const file of PRIVATE) {
    await mkdir(join(home, file, '..'), { recursive: true, mode: 0o700 });
    await writeFile(join(home, file), `${SECRET}\n`, { mode: 0o600 });
  }
  await chmod(home, 0o710);
  if (isolated) {
    await useTestJail(paths);
  }

  const deps = {
    paths,
    env: gitEnv({ PATH: process.env.PATH ?? '', HOME: home, ...env }),
    log: createLogger({ level: 'silent' }),
    isolated,
  };
  const project = /** @type {Project} */ (
    /** @type {unknown} */ ({
      id: 'p_demo',
      name: 'demo',
      sourceKind: 'git',
      source: root,
      defaultBranch: 'main',
    })
  );
  const manager = createWorkspaceManager(deps);
  /** @param {string} id - Job
   * @param {Partial<Job>} [fields] - More of it
   * @param {Record<string, string>} [auth] - The login of a Git account
   * @returns {Promise<Workspace>}
   */
  const prepare = async (id, fields, auth) => {
    const work = await manager.prepare(jailJob(id, fields), project, auth);
    work.repositoryIdentity = await repositoryIdentity(project, {
      cwd: work.root,
      env: isolated ? pinnedEnv(work, deps.env) : deps.env,
    });
    return work;
  };

  return { home, root, paths, deps, project, manager, prepare };
};

/**
 * Runs a shell script where a git command of the daemon runs for a checkout.
 *
 * @param {{ env: Record<string, string> }} deps - The daemon's environment
 * @param {Workspace} workspace - The checkout
 * @param {string} script - What to run
 * @param {number} [timeoutMs] - How long it may take
 * @returns {Promise<CommandResult>}
 */
export const runInside = (deps, workspace, script, timeoutMs = 60_000) =>
  runGit(['-c', `alias.inside=!${script}`, 'inside'], {
    cwd: workspace.root,
    env: pinnedEnv(workspace, deps.env),
    timeoutMs,
  });

/**
 * One pass of the janitor over idle checkouts.
 *
 * @param {TestContext} t - Cleanup
 * @param {NonNullable<Awaited<ReturnType<typeof jailHome>>>} h - Workspaces
 * @param {Project[]} [folders] - Projects that are a folder of the owner
 * @returns {Promise<JanitorReport>}
 */
export const clean = async (t, h, folders = []) => {
  const services = await createTestServices();
  t.after(() => services.cleanup());
  for (const { name, sourceKind, source } of folders) {
    await services.services.projects.create(
      /** @type {any} */ ({ name, sourceKind, source })
    );
  }
  const settings = await services.services.settings.get('janitor');
  return runJanitor(
    /** @type {any} */ ({
      services: services.services,
      paths: h.paths,
      nodeId: 'n',
      now: Date.now() + 90 * 24 * 3_600_000,
      settings: { ...settings, docker: { enabled: false } },
      deps: {
        git: createCommandRunner('git', h.deps.env),
        busyPaths: async () => new Set(),
        diskUsage: async () => ({ path: '/', usedPct: 10, freeBytes: 1 }),
      },
      apply: true,
      full: true,
      leader: false,
      lastFullAt: null,
    })
  );
};
