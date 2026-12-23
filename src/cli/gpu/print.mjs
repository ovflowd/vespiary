/** @import { CommandContext, GpuPlan, GpuStepResult } from '../types.d.ts' */

/**
 * The driver, distro and Docker line of a host with a GPU.
 *
 * @param {GpuPlan} plan - The plan
 * @returns {string} The line
 */
const hostLine = ({ host, user, rootless }) => {
  const version = host.driverVersion ? ` (${host.driverVersion})` : '';
  const driver = host.driverLoaded ? `loaded${version}` : 'not loaded';
  const docker = rootless ? 'rootless' : 'rootful';

  return `driver ${driver}; ${host.distro.id ?? 'unknown distribution'}; Docker for ${user} ${docker}`;
};

/**
 * Prints one step's result.
 *
 * @param {CommandContext['out']} out - The output
 * @param {GpuPlan} plan - The plan
 * @param {GpuStepResult} result - The step's result
 * @returns {void}
 */
const printStep = (out, plan, result) => {
  const why = plan.steps.find(item => item.id === result.id)?.why ?? result.id;
  if (result.status === 'ran') {
    out.success(why);
  } else if (result.status === 'failed') {
    out.error(`${why}: ${result.error}`);
  } else {
    out.warn(`${why}:`);
    out.line(`  ${result.command}`);
  }
};

/**
 * Prints what was found, what ran and what is left to run.
 *
 * @param {CommandContext} ctx - The command context
 * @param {{ plan: GpuPlan, results: GpuStepResult[] }} outcome - The plan and
 * its steps' results
 * @returns {void}
 */
export const printGpu = ({ out }, { plan, results }) => {
  const { host } = plan;
  const gpus = host.gpus.length > 0 ? `: ${host.gpus.join(', ')}` : '';
  out.info(`GPU: ${host.vendor ?? 'none'}${gpus}`);
  if (host.platform === 'linux' && host.vendor) {
    out.info(hostLine(plan));
  }

  for (const result of results) {
    printStep(out, plan, result);
  }

  for (const note of plan.notes) {
    out.warn(note);
  }

  if (plan.steps.length > 0 && results.every(item => item.status === 'ran')) {
    out.line(
      "  next: vespiary doctor, run as the daemon's user, runs a GPU container as the agent user"
    );
  }
};
