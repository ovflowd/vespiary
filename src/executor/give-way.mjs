import { getPriority, setPriority } from 'node:os';

import { runCommand } from '#core/process.mjs';

import { JOB_NICE, JOBS_CPU_WEIGHT } from './constants.mjs';

/**
 * Holds the memory pool of all jobs. Only the CPU weight of this one counts
 * against the rest of the machine.
 */
export const JOBS_SLICE = 'vespiary.slice';

/**
 * Lets the programs of the person at the machine and the daemon go first: what
 * the wrapper starts from here on inherits its nice value. A job runs as well
 * where the system does not allow it.
 */
export const giveWay = () => {
  try {
    if (getPriority() < JOB_NICE) {
      setPriority(JOB_NICE);
    }
  } catch {
    // The job then competes as any other program does.
  }
};

/**
 * Gives the jobs of a user service their CPU weight. The memory pool works
 * without it, so a refusal is no failure.
 *
 * @param {Parameters<typeof runCommand>[2]} options - The user manager's
 * environment
 * @returns {Promise<void>}
 */
export const lowerUserSlice = async options => {
  await runCommand(
    'systemctl',
    [
      '--user',
      'set-property',
      '--runtime',
      JOBS_SLICE,
      `CPUWeight=${JOBS_CPU_WEIGHT}`,
    ],
    options
  );
};
