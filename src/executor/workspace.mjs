import { hash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { pathExists } from '#core/file-entry.mjs';
import { createKeyedLocks } from '#core/schedule.mjs';
import { isFileProject } from '#services/projects.mjs';

import {
  behindBase,
  compareTarget,
  integrateBase,
  stageResolution,
} from './base-freshness.mjs';
import { mergeBases } from './branches.mjs';
import { assertPacksMatch, assertWhole } from './clone-damage.mjs';
import { withSoundClone } from './clone-repair.mjs';
import { PermanentJobError } from './errors.mjs';
import { chmodNoFollow } from './files.mjs';
import { startOf } from './final-commits.mjs';
import { finalizeWorkspace } from './finalize.mjs';
import { isCheckRun, isIntegration } from './integration-job.mjs';
import { loadMerge } from './merge-work.mjs';
import { plainWorkspace } from './repair-workspace.mjs';
import {
  assertLockedDown,
  assertStillLockedDown,
  lockDown,
  repairRepo,
  snapshotRepo,
} from './repo-guard.mjs';
import { readsHistory, shareHistory } from './review-history.mjs';
import { TRACKING } from './tracking-refs.mjs';
import { recover, saveUnfinished } from './unfinished.mjs';
import { createWorkspaceContext } from './workspace-context.mjs';
import {
  addWorktree,
  commonDirOf,
  loadFiles,
  locateFolder,
  syncClone,
} from './worktree.mjs';

/** @import { Job, Project } from '#services/types.d.ts' */
/**
 * @import {
 *   FinalizeInput,
 *   FinalizeResult,
 *   FinalNote,
 *   GuardSnapshot,
 *   RepairInput,
 *   Workspace,
 *   WorkspaceContext,
 *   WorkspaceManager,
 *   WorkspaceManagerDeps,
 * } from './types.d.ts'
 */

/** A commit that is built again of the same work has other dates, so another
 * id. What it holds says that it is the same, so a check job reports that too.
 * @param {WorkspaceContext} context - The workspace context
 * @param {Job} job - The job
 * @param {Workspace} workspace - Its checkout, before anything ran in it
 * @returns {Promise<string|undefined>} A digest of the tree, parents and message of its commit, for a check job of the queue */
async function contentOf(context, job, { repoDir, baseCommit }) {
  if (!isCheckRun(job) || !repoDir) {
    return;
  }
  const raw = await context.probe(
    ['cat-file', 'commit', String(baseCommit)],
    context.at(repoDir)
  );
  const end = raw?.indexOf('\n\n') ?? -1;
  if (end === -1) {
    return;
  }
  const headers = String(raw).slice(0, end).split('\n');
  const kept = headers.filter(line => /^(?:tree|parent) /.test(line));
  return hash('sha256', JSON.stringify([kept, String(raw).slice(end + 2)]));
}

/**
 * A git project's workspace: a worktree of the project's shared clone.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {Job} job - The job
 * @param {Project} project - A `git` project
 * @param {Record<string, string>} auth - Added to clone and fetch's
 * environment: the job's git credential
 * @returns {Promise<Workspace>} The workspace
 */
const gitWorkspace = async (context, job, project, auth) => {
  const repoDir = await syncClone(context, project, auth);
  const worktree = context.paths.worktree(project.name, job.id);
  const commonDir = join(repoDir, '.git');
  const added = await addWorktree(context, {
    job,
    repoDir,
    worktree,
    remote: true,
    commonDir,
    auth,
  });
  if (isIntegration(job)) {
    // Landing reads every version since the last one both sides know, which
    // `--boundary` adds with a dash, and does so without a credential.
    const { mergeHead, reviewedBase, repairFrom } = job.metadata;
    const at = context.at(repoDir);
    const start = String(reviewedBase ?? repairFrom);
    const sides = [added.baseCommit, String(mergeHead)];
    const history = await context.probe(
      ['rev-list', '--boundary', ...sides, `^${start}`],
      at
    );
    // Git first merges what both sides have in common, which can begin before
    // the reviewed range.
    const shared = await mergeBases(context, at, [start, ...sides]);
    const commits = [...shared, history?.replaceAll('-', '')];
    await loadFiles(context, repoDir, commits, auth);
  }

  // As the host named it, also when the clone no longer has it.
  const { defaultBranch } = project;
  const defaultTip = defaultBranch
    ? (context.tips.get(repoDir)?.get(`${TRACKING}${defaultBranch}`) ?? null)
    : null;

  return {
    cwd: worktree,
    root: worktree,
    isGit: true,
    remote: true,
    defaultTip,
    repoDir,
    commonDir,
    ...added,
  };
};

/** What a machine left empty or cut off when it stopped is there when the
 * daemon starts again, and finding it takes a second for some thousand files.
 * So one job in the life of the daemon looks at all of a clone.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @returns {(gitDir: string) => Promise<void>} The check for a job's start */
const wholeOnce = context => async gitDir => {
  if (context.scanned.has(gitDir)) {
    await assertPacksMatch(gitDir);
    return;
  }
  await assertWhole(gitDir);
  context.scanned.add(gitDir);
};

/** A git project's workspace, from a clone that is repaired if it has to be.
 *
 * @type {typeof gitWorkspace} */
const soundGitWorkspace = (context, job, project, auth) => {
  // A job need not read what is damaged, so its start looks for it. A review
  // keeps to what it reads: its own checks say where a history was cut.
  const check = job.kind === 'review' ? undefined : wholeOnce(context);

  return withSoundClone(context, { project, auth, check }, () =>
    gitWorkspace(context, job, project, auth)
  );
};

/** Runs work that reads a project's repository. Only a `git` project has a
 * clone that can be repaired, so the work must be safe to run again.
 *
 * @template T
 * @param {WorkspaceContext} context - The workspace context
 * @param {{ project: Project, auth: Record<string, string> }} clone - The
 * project and the job's git credential
 * @param {() => Promise<T>} work - What reads it
 * @returns {Promise<T>} What it returned */
const onClone = (context, clone, work) =>
  clone.project.sourceKind === 'git'
    ? withSoundClone(context, clone, work)
    : work();

/**
 * A file project's workspace: a worktree of its snapshot repository, which
 * the executor pulled just before. The repository has no remote: the job's
 * branch starts at the snapshot, and its changes go back only through an
 * approved write. Isolated, jobs cannot open that repository.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {Job} job - The job
 * @param {Project} project - An `sftp`, `scp` or `smb` project
 * @returns {Promise<Workspace>} The workspace
 */
const snapshotWorkspace = async (context, job, project) => {
  const repoDir = context.paths.repo(project.name);
  const commonDir = join(repoDir, '.git');
  const pulled = await pathExists(commonDir);
  if (!pulled) {
    throw new PermanentJobError(
      `project ${project.name} has no snapshot of its remote yet`
    );
  }

  context.gitDirs.set(repoDir, commonDir);
  if (context.isolated) {
    // Also where a clone of an earlier project with this name was.
    const folder = await realpath(repoDir);
    await chmodNoFollow(folder, 0o700);
    await lockDown(context, commonDir);
  }

  const worktree = context.paths.worktree(project.name, job.id);
  const added = await addWorktree(context, {
    job,
    repoDir,
    worktree,
    remote: false,
    commonDir,
  });

  const workspace = {
    cwd: worktree,
    root: worktree,
    isGit: true,
    remote: false,
    repoDir,
    commonDir,
    ...added,
  };
  if (readsHistory(job)) {
    const history = await shareHistory(context, job, workspace, { project });
    await history.seal();
  }

  return workspace;
};

/**
 * A path project's workspace: a worktree of the repository the folder is in
 * (running in that folder of it), or the folder itself for a read-only job
 * outside git.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {Job} job - The job
 * @param {Project} project - A `path` project
 * @returns {Promise<Workspace>} The workspace
 */
const folderWorkspace = async (context, job, project) => {
  const folderExists = await pathExists(project.source);
  if (!folderExists) {
    throw new PermanentJobError(`project folder ${project.source} is missing`);
  }

  const location = await locateFolder(context, project.source);
  if (!location) {
    if (job.kind === 'review' && job.parentId) {
      throw new PermanentJobError('review commit unavailable outside Git');
    }
    const checks = isCheckRun(job);
    // Checks and their setup may change files, here the owner's own.
    if (job.mode === 'rw' || checks) {
      throw new PermanentJobError(
        `project ${project.name} is a plain folder, not a git repository: ${checks ? 'checks need one' : 'only read-only jobs can run there'}`
      );
    }

    return plainWorkspace(project.source, project.source);
  }

  const { toplevel, subdir } = location;
  // Isolated, a job can have written settings that name another top.
  const commonDir = await commonDirOf(
    context,
    context.isolated ? project.source : toplevel
  );
  if (context.isolated) {
    await assertLockedDown(context, commonDir);
  }

  if (commonDir === join(toplevel, '.git')) {
    context.gitDirs.set(toplevel, commonDir);
  }

  const worktree = context.paths.worktree(project.name, job.id);
  const added = await addWorktree(context, {
    job,
    repoDir: toplevel,
    worktree,
    remote: false,
    commonDir,
  });
  const cwd = subdir ? join(worktree, subdir) : worktree;

  return {
    cwd,
    root: worktree,
    isGit: true,
    remote: false,
    repoDir: toplevel,
    commonDir,
    ...added,
  };
};

/**
 * Job workspaces: worktrees of a project's repository, the guards on the
 * repository they share, and the commit and push at the end. Work on one
 * project runs one at a time.
 *
 * @param {WorkspaceManagerDeps} deps - Paths, git environment, logger and
 * whether agents run as another user
 * @returns {WorkspaceManager} The manager
 */
export const createWorkspaceManager = deps => {
  const context = createWorkspaceContext(deps);
  const locks = createKeyedLocks();

  return {
    /**
     * Clones or fetches, then adds (or reuses) the job's worktree.
     *
     * @param {Job} job - The job
     * @param {Project} project - Its project
     * @param {Record<string, string>} [auth] - The job's git credential, as
     * environment for clone and fetch
     * @param {() => Promise<void>} [before] - Runs first under the
     * project's lock: a file project's snapshot commit never races another
     * job's worktree add
     * @returns {Promise<Workspace>} Where the agent runs
     */
    prepare(job, project, auth = {}, before) {
      return locks.run(project.id, async () => {
        await before?.();

        return prepareWorkspace(context, job, project, auth);
      });
    },

    /** Keep stopped edits separate from the final commit.
     * @param {Workspace} workspace - Stopped checkout
     * @param {Job} job - Attempt
     * @param {Project} project - Source
     * @returns {Promise<void>} */
    saveUnfinished(workspace, job, project) {
      return locks.run(project.id, () =>
        saveUnfinished(context, workspace, job, project)
      );
    },

    /**
     * What a checkout has before its job's agent starts.
     *
     * @param {Workspace} workspace - Prepared checkout
     * @returns {Promise<FinalNote>} Commits that are not the job's
     */
    start(workspace) {
      return startOf(context, workspace);
    },

    /** Check the target after fetching remote changes, and load what
     * `compareTarget` reads, which gets no credential.
     * @param {Workspace} workspace - Prepared checkout
     * @param {Job} job - Running job
     * @param {Project} project - Source project
     * @param {Record<string,string>} auth - Transport environment
     * @returns {Promise<string | null>}
     * The refreshed comparison for the locked project checkout.
     */
    refreshBase(workspace, job, project, auth) {
      return locks.run(project.id, () =>
        onClone(context, { project, auth }, () =>
          freshTarget(context, workspace, job, { project, auth })
        )
      );
    },

    /** Merge exactly the commit just compared, under the same project lock.
     * @param {Workspace} workspace - Completed checkout
     * @param {Job} job - Finished job
     * @param {Project} project - Repository
     * @param {{target:string,auth:Record<string,string>}} remote - Pinned target and transport
     * @returns {Promise<Workspace>} Checkout for the next turn or publication
     */
    integrateTarget(workspace, job, project, remote) {
      const { auth } = remote;

      return locks.run(project.id, async () => {
        await assertStillLockedDown(context, workspace);
        return onClone(context, { project, auth }, () =>
          integrateBase(context, workspace, job, remote)
        );
      });
    },

    /**
     * Compares finished work with a target it does not contain.
     *
     * @param {Workspace} workspace - Completed checkout
     * @param {Job} job - Finished job
     * @param {string} target - Newest target commit
     * @returns {ReturnType<typeof compareTarget>} The target commit it was
     * checked on, and its conflicts
     */
    async compareTarget(workspace, job, target) {
      await assertStillLockedDown(context, workspace);

      return compareTarget(context, workspace, job, target);
    },

    /**
     * Records what a job must leave as it found it in the shared repository.
     *
     * @param {string | null} commonDir - The shared git dir, or null for a
     * plain folder
     * @returns {Promise<GuardSnapshot | null>} The snapshot, or null without a
     * repository
     */
    snapshot(commonDir) {
      return snapshotRepo(context, commonDir);
    },

    /**
     * Restores what a job changed in the shared repository.
     *
     * @param {RepairInput} input - The repository, its snapshot and where
     * evidence goes
     * @returns {Promise<string[]>} What was found and repaired
     */
    repair(input) {
      return repairRepo(context, input);
    },

    /**
     * Commits what the agent left uncommitted and pushes the branch when asked.
     *
     * @param {FinalizeInput} input - The workspace, job, git user, signing
     * config and push settings
     * @returns {Promise<FinalizeResult>} What was committed and pushed
     */
    finalize(input) {
      return finalizeWorkspace(context, input);
    },
  };
};

/** Fetch, then compare the checkout with its target.
 * @param {WorkspaceContext} context - Git runner
 * @param {Workspace} workspace - Prepared checkout
 * @param {Job} job - Running job
 * @param {{ project: Project, auth: Record<string,string> }} from - Source
 * @returns {Promise<string | null>} The target that the checkout lacks */
async function freshTarget(context, workspace, job, { project, auth }) {
  if (workspace.remote) {
    await syncClone(context, project, auth);
  }
  await assertStillLockedDown(context, workspace);
  if (job.mode === 'rw' && !isIntegration(job)) {
    await stageResolution(context, workspace, job.id);
  }
  const target = await behindBase(context, workspace, job);
  if (target && workspace.remote) {
    await loadMerge(context, workspace, [target, 'HEAD'], auth);
  }
  return target;
}

/** Recover before integrating a newer base so retained edits are included.
 * @param {WorkspaceContext} context - Git runner
 * @param {Job} job - Current job
 * @param {Project} project - Source
 * @param {Record<string,string>} auth - Transport credentials
 * @returns {Promise<Workspace>} Checkout for the agent */
async function prepareWorkspace(context, job, project, auth) {
  if (isFileProject(project)) {
    const workspace = await snapshotWorkspace(context, job, project);
    await recover(context, workspace, job, project);
    return workspace;
  }
  const prepare =
    project.sourceKind === 'git' ? soundGitWorkspace : folderWorkspace;
  const workspace = await prepare(context, job, project, auth);
  const clone = { project, auth };
  await onClone(context, clone, () =>
    recover(context, workspace, job, project)
  );
  if (workspace.cwd !== workspace.root) {
    const cwdExists = await pathExists(workspace.cwd);
    if (!cwdExists) {
      throw new PermanentJobError(
        `${relative(workspace.root, workspace.cwd)} does not exist at ${job.baseRef ?? 'HEAD'}`
      );
    }
  }
  const testedContent = await contentOf(context, job, workspace);
  if (testedContent) {
    workspace.testedContent = testedContent;
  }
  if (!readsHistory(job) || !workspace.isGit) {
    return onClone(context, clone, () =>
      integrateBase(context, workspace, job, { auth })
    );
  }
  // All that is read of a review from here on has ids of its content. What is
  // damaged there is for its own checks to say, so nothing runs again.
  const history = await shareHistory(
    context,
    job,
    /** @type {Parameters<typeof shareHistory>[2]} */ (workspace),
    { project, auth }
  );
  const reviewed = await integrateBase(context, workspace, job, {
    auth,
    history,
  });
  await history.seal();
  return reviewed;
}
