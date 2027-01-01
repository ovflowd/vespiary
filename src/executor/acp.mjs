// Which jobs run through the ACP adapter, and their command line. Only a job's
// own Claude Code run does: reviews, merge queue jobs, first fixes, hunk
// repairs and the orchestrator keep the CLI.

import { hunkJob } from '#git/queue/repair-policy.mjs';
import { ADAPTER_VERSION, FALLBACK_MAX } from '#providers/acp/constants.mjs';
import { installedAdapter } from '#providers/acp/install.mjs';
import { adapterProblem, throughAcp } from '#providers/acp/invocation.mjs';
import { acpEnabled } from '#providers/acp/switch.mjs';

import { isCauseJob, isIntegration } from './integration-job.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { DetectResult, Invocation } from '#providers/types.d.ts' */
/** @import { ExecutorRuntime, TrackedJob } from './types.d.ts' */

/**
 * @param {TrackedJob['state']['job']} job - A job
 * @returns {boolean} Whether it is a run the adapter may take
 */
const authorRun = job =>
  job.provider === 'claude' &&
  job.kind === 'agent' &&
  job.createdBy !== 'merge-queue' &&
  !hunkJob(job) &&
  !isCauseJob(job) &&
  !isIntegration(job);

/**
 * The adapter's entry point, when this job runs through it: the switch is on,
 * this node has the pinned version and a Claude Code new enough for it, and no
 * extra arguments are set, which have no form there. A satellite takes the
 * switch from its primary, with the job.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {DetectResult} detected - What detection found of the CLI
 * @param {Settings} all - Every settings section
 * @returns {Promise<{ entry: string } | { fallback: string } | null>} The
 * entry point, why the CLI runs although the switch is on, or null for a job
 * the switch is not about
 */
export const acpAdapter = async (runtime, item, detected, all) => {
  const { job } = item.state;
  if (!authorRun(job) || process.platform === 'win32') {
    return null;
  }
  let on = job.acp === true;
  if (!job.agent) {
    on = await acpEnabled(runtime.ctx.services);
  }
  if (!on) {
    return null;
  }

  const entry = await installedAdapter(runtime.paths.home);
  const problem = adapterProblem({
    entry,
    version: detected.version ?? '',
    extraArgs: all.providers.claude.extraArgs,
  });
  if (problem) {
    runtime.log.info({ jobId: item.id }, `using the CLI, as ${problem}`);
    return { fallback: problem.slice(0, FALLBACK_MAX) };
  }

  return { entry: /** @type {string} */ (entry) };
};

/**
 * What a job's invocations become, decided once for the whole attempt, so a
 * resumed round runs the way the first one did.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {DetectResult} detected - What detection found of the CLI
 * @param {Settings} all - Every settings section
 * @returns {Promise<{ through: (run: Invocation) => Invocation, acp?:
 * { version: string } | { fallback: string } }>} Puts the bridge in, or leaves
 * the invocation as it is, and what the job keeps of it
 */
export const acpBridge = async (runtime, item, detected, all) => {
  const choice = await acpAdapter(runtime, item, detected, all);
  const entry = choice && 'entry' in choice ? choice.entry : null;
  const acp =
    choice && 'entry' in choice ? { version: ADAPTER_VERSION } : choice;
  /** @param {Invocation} run - The CLI's invocation
   * @returns {Invocation} What the job starts */
  const through = run => (entry ? throughAcp(entry, run) : run);

  return { through, ...(acp && { acp }) };
};
