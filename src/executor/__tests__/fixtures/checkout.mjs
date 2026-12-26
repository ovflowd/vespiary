/** @import { WorkspaceManager, WorkspaceContext, FinalizeResult } from '#executor/types.d.ts' */

import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createLogger } from '#core/logger.mjs';
import { createPaths } from '#core/paths.mjs';
import { dropJail } from '#executor/git-jail/index.mjs';
import { gitEnv } from '#executor/git.mjs';
import { addWork } from '#executor/merge-work.mjs';
import { createWorkspaceContext } from '#executor/workspace-context.mjs';
import { createWorkspaceManager } from '#executor/workspace.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';
import { sandboxProblem, useTestJail } from '#test/git-jail.mjs';

/** @import {TestContext} from 'node:test' */
/** @import {Job,Project} from '#services/types.d.ts' */
/** @import {Workspace} from '#executor/types.d.ts' */

/** A checkout an agent that runs as another user has left.
 * @param {TestContext} t - Cleanup scope
 * @returns {Promise<{ dir: string; at: (name: string) => Buffer<ArrayBuffer>; put: (name: string, text?: string) => Promise<void>; stage: () => Promise<string | void>; compare: () => Promise<{ staged: string; expected: string; }>; }>}
 */
export const setup = async t => {
  const dir = await createSourceRepo();
  const home = await mkdtemp(join(tmpdir(), 'vespiary-stage-'));
  const paths = createPaths(home);
  await useTestJail(paths);
  t.after(async () => {
    dropJail(paths);
    await rm(home, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  });
  const context = createWorkspaceContext({
    paths,
    env: gitEnv({ PATH: process.env.PATH, HOME: home }),
    log: createLogger({ level: 'silent' }),
    isolated: true,
  });
  const gitDir = join(dir, '.git');
  const env = context.worktreeEnv({ root: dir, gitDir, commonDir: gitDir });
  /**
   * @param {string} name - File, with a character for each of its bytes
   * @returns {Buffer<ArrayBuffer>}
   */
  const at = name =>
    Buffer.concat([Buffer.from(`${dir}/`), Buffer.from(name, 'latin1')]);
  const options = { cwd: dir, env };
  const index = join(dir, '.git/index');
  const before = join(dir, '.git/index-before');
  return {
    dir,
    at,
    /** @param {string} name - File @param {string} [text] */
    put: async (name, text = `${name}\n`) => {
      await mkdir(join(dir, name, '..'), { recursive: true });
      await writeFile(at(name), text);
    },
    stage: () => addWork(context, options, null),
    /**
     * What is staged now, and what `git add` stages.
     * @returns {Promise<{ staged: string; expected: string; }>}
     */
    compare: async () => {
      await copyFile(index, before);
      await addWork(context, options, null);
      const staged = git(dir, ['ls-files', '--stage']);
      await copyFile(before, index);
      git(dir, ['-c', 'advice.addEmbeddedRepo=false', 'add', '-A']);
      return { staged, expected: git(dir, ['ls-files', '--stage']) };
    },
  };
};

/** @param {string} dir - Where to make a repository with one commit */
export const nested = async dir => {
  await mkdir(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  await writeFile(join(dir, 'file'), 'one\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-qm', 'nested']);
};

/** @param {string} dir - Checkout @param {string} message - Subject */
export const commitAll = (dir, message) => {
  git(dir, ['-c', 'advice.addEmbeddedRepo=false', 'add', '-A']);
  git(dir, ['commit', '-qm', message]);
};

/** @param {string} folder - Project folder whose git dir only its owner may write */
export const lock = async folder => {
  for (const name of ['', 'config', 'hooks', 'info']) {
    await chmod(join(folder, '.git', name), name === 'config' ? 0o644 : 0o755);
  }
};

/**
 * @param {string} id @param {object} [fields]
 * @returns {Job}
 */
export const job = (id, fields) =>
  /** @type {Job} */ ({
    id,
    title: 'Edit',
    mode: 'rw',
    branch: null,
    baseRef: null,
    metadata: {},
    ...fields,
  });

/** Jobs whose agents run as another user, so what they leave in a checkout must
 * not run in the daemon.
 * @param {TestContext} t - Cleanup scope
 * @param {'git'|'path'} [sourceKind]
 * @returns {Promise<{ noSandbox: string | null; source: string; home: string; manager: WorkspaceManager; context: WorkspaceContext; seen: string; trap(dir: string): Promise<void>; project: Project; finalize: (workspace: Workspace, task: Job) => Promise<FinalizeResult>; }>}
 */
export const isolated = async (t, sourceKind = 'git') => {
  const source = await createSourceRepo();
  const home = await mkdtemp(join(tmpdir(), 'vespiary-nested-'));
  const paths = createPaths(home);
  const noSandbox = await sandboxProblem(paths);
  await useTestJail(paths);
  t.after(async () => {
    dropJail(paths);
    await rm(home, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  });
  const deps = {
    paths,
    env: gitEnv({ PATH: process.env.PATH, HOME: home }),
    log: createLogger({ level: 'silent' }),
    isolated: true,
  };
  const manager = createWorkspaceManager(deps);
  const shared = sourceKind === 'git' ? paths.repo('demo') : source;
  // The Git jail lets a program write here, whatever the command.
  const seen = join(shared, '.git', 'seen');
  return {
    /** Why nothing here keeps the files of a checkout from a commit. */
    noSandbox,
    source,
    home,
    manager,
    context: createWorkspaceContext(deps),
    seen,
    /** Runs a command of the agent if git looks into this repository.
     * @param {string} dir - Its checkout */
    async trap(dir) {
      git(dir, ['config', 'filter.job.clean', `touch '${seen}'; cat`]);
      git(dir, ['config', 'hook.job.event', 'post-index-change']);
      git(dir, ['config', 'hook.job.command', `touch '${seen}'; :`]);
      git(dir, ['config', 'diff.external', `touch '${seen}'; :`]);
      await writeFile(join(dir, '.gitattributes'), '* filter=job\n');
      // The size stays the same, so git has to read it.
      await writeFile(join(dir, 'file'), 'two\n');
    },
    project: /** @type {Project} */ ({
      id: 'p_demo',
      name: 'demo',
      sourceKind,
      source: sourceKind === 'git' ? `file://${source}` : source,
    }),
    /**
     * @param {Workspace} workspace @param {Job} task
     * @returns {Promise<FinalizeResult>}
     */
    finalize: (workspace, task) =>
      manager.finalize({
        workspace,
        job: task,
        push: false,
        gitUser: { name: 'Demo', email: null },
        signing: null,
        pushEnv: {},
      }),
  };
};
