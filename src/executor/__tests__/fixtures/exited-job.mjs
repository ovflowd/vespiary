/** @import { TrackedJob } from '#executor/types.d.ts' */

import { mkdir, writeFile } from 'node:fs/promises';

import { newTrackedJob } from '#executor/job-files.mjs';
import { freshState } from '#executor/state.mjs';

/** @import { Project } from '#services/types.d.ts' */
/** @import { ExecutorHarness } from '#test/types.d.ts' */
/** @import { ExecJob } from '#executor/types.d.ts' */

/**
 * Queues a Git job for a test of the executor's finish step.
 *
 * @param {ExecutorHarness} h - Test harness
 * @param {boolean} pushBranches - Whether to push the finished branch
 * @returns {Promise<Project>}
 */
export const queueEdit = async (h, pushBranches) => {
  const project = await h.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://git.example.com/acme/demo.git',
    pushBranches,
  });
  await h.services.queue.enqueue(
    { project: 'demo', title: 'Edit', prompt: 'Go.', provider: 'claude' },
    { by: 'test' }
  );

  return project;
};

/**
 * Simulates a successful wrapper exit without starting an agent.
 *
 * @param {ExecutorHarness} h - Test harness
 * @param {ExecJob & {project: Project}} job - Leased job with its project
 * @param {number} time - Timestamps reported by the wrapper
 * @returns {Promise<TrackedJob>}
 */
export const exitedJob = async (h, job, time) => {
  const item = newTrackedJob(h.clock, job, {
    ...freshState(job),
    phase: 'launched',
    push: job.project.pushBranches,
    launchedAt: h.clock.now(),
    workspace: {
      cwd: h.paths.home,
      root: h.paths.home,
      isGit: true,
      remote: true,
      repoDir: h.paths.home,
      commonDir: null,
      gitDir: null,
      branch: `vespiary/${job.id}`,
      baseCommit: 'b'.repeat(40),
      created: true,
      repositoryIdentity: null,
    },
  });
  const files = h.paths.job(job.id);
  await mkdir(files.dir, { recursive: true });
  await writeFile(
    files.status,
    JSON.stringify({
      exitCode: 0,
      signal: null,
      reason: 'exit',
      error: null,
      isError: false,
      sessionId: null,
      resultText: 'Done',
      usage: [],
      startedAt: time,
      finishedAt: time,
    })
  );

  return item;
};
