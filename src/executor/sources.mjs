import { unavailable } from '#core/errors.mjs';
import { isFileProject } from '#services/projects.mjs';
import { createSourceGit } from '#sources/git.mjs';
import { refreshSnapshot } from '#sources/manager.mjs';
import { readSnapshotState } from '#sources/snapshot.mjs';
import { proposeWrite } from '#sources/write-proposal.mjs';

import { PermanentJobError } from './errors.mjs';
import { trustedInstructions } from './review-instructions.mjs';

/** @import { Project } from '#services/types.d.ts' */
/** @import { SourcesDeps } from '#sources/types.d.ts' */
/** @import { ExecutorRuntime, TrackedJob, Workspace } from './types.d.ts' */

/**
 * The sources manager's dependencies, from the executor's runtime.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {SourcesDeps} The dependencies
 */
const sourcesDeps = runtime => ({
  services: runtime.ctx.services,
  paths: runtime.paths,
  tools: runtime.sourceTools,
  git: createSourceGit(runtime.gitEnvironment),
  clock: runtime.ctx.clock,
  log: runtime.log,
  nodeId: runtime.ctx.nodeId,
});

/**
 * Pulls a file project's snapshot before its job gets a worktree, and audits
 * the pull when one ran (a fresh snapshot is reused). A changed host key or a
 * refused tree fails the job for good; an unreachable remote may come back,
 * so the job is retried.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {Project} project - The job's project
 * @param {string} jobId - The job, for the audit entry
 * @returns {Promise<void>}
 */
export const prepareSource = async (runtime, project, jobId) => {
  if (!isFileProject(project)) {
    return;
  }

  if (runtime.ctx.config.cluster.mode === 'satellite') {
    throw unavailable(
      `project ${project.name} is a file project: its jobs run on nodes with the store`
    );
  }

  const startedAt = runtime.ctx.clock.now();
  let state;

  try {
    state = await refreshSnapshot(sourcesDeps(runtime), project);
  } catch (error) {
    const code = /** @type {{ code?: string }} */ (error).code;

    if (code === 'E_UNAVAILABLE') {
      throw error;
    }

    throw new PermanentJobError(
      `could not pull ${project.name}: ${/** @type {Error} */ (error).message}`
    );
  }

  if (state.pulledAt >= startedAt) {
    await runtime.ctx.services.audit.record({
      actor: 'vespiary',
      via: 'executor',
      action: 'source.pull',
      target: project.id,
      data: { job: jobId, commit: state.commit, changed: state.changed },
    });
  }
};

/**
 * The commit of a file project's last pull, as the daemon noted it. Jobs can
 * move the branch it is on.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {Project} project - A job's project
 * @returns {Promise<string | null>} Null for any other project
 */
const pulledCommit = async (runtime, project) => {
  if (!isFileProject(project)) {
    return null;
  }

  const state = await readSnapshotState(runtime.paths.home, project.id);

  return state?.commit ?? null;
};

/**
 * The instructions a reviewer gets. The ones for files from a server can be
 * in its repository already, taken from the pull before it was made.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {Workspace} workspace - The review's checkout
 * @param {Project} project - Its project
 * @returns {ReturnType<typeof trustedInstructions>} The instructions
 */
export const instructionsFor = async (runtime, workspace, project) => {
  if (workspace.instructions) {
    return workspace.instructions;
  }
  const snapshot = await pulledCommit(runtime, project);

  return trustedInstructions(
    workspace,
    { defaultBranch: project.defaultBranch, snapshot },
    runtime.gitEnvironment
  );
};

/**
 * Opens the approval that writes a finished file-project job's changes back
 * to the remote, recording it in the job's result metadata. A failure is
 * reported there too: the job's own result still counts.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {Record<string, unknown>} metadata - The result metadata, changed
 * in place
 * @returns {Promise<void>}
 */
export const proposeSourceWrite = async (runtime, item, metadata) => {
  const { job, workspace } = item.state;
  let project = job.project;

  if (!project) {
    project = await runtime.ctx.services.projects.get(job.projectId);
  }

  if (
    !isFileProject(project) ||
    !workspace?.baseCommit ||
    typeof metadata.commit !== 'string' ||
    !metadata.commits
  ) {
    return;
  }

  try {
    const write = await proposeWrite(sourcesDeps(runtime), {
      project,
      jobId: job.id,
      title: job.title,
      baseCommit: workspace.baseCommit,
      headCommit: metadata.commit,
    });

    metadata.sourceWrite = write
      ? {
          id: write.id,
          approvalId: write.approvalId,
          files: write.changes.length,
        }
      : null;
  } catch (error) {
    metadata.sourceWriteError = /** @type {Error} */ (error).message;
    runtime.log.warn(
      { err: error, jobId: job.id },
      'could not open the write-back approval'
    );
  }
};
