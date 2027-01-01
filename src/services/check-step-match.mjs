// Patterns and file names come from outside, so they are matched in a thread
// of their own that can be stopped. Without an answer everything runs.
import { Worker } from 'node:worker_threads';

import { MAX_PATHS } from './check-step-globs.mjs';

/** @import { StepList, StepMatch } from './check-steps.mjs' */

const TIME_LIMIT_MS = 5000;
const FAILED = 'Matching the changed files failed';

/**
 * @param {StepList} list - The steps of a project
 * @param {string} reason - Why nothing could be decided
 * @returns {StepMatch} Every step is needed
 */
const undecided = ({ steps }, reason) => ({
  all: true,
  reason,
  steps: steps.map(() => ({ when: true, tests: [] })),
});

/**
 * Tells which steps the changed files call for.
 *
 * @param {StepList} list - From `stepsOf`
 * @param {string[]} paths - Changed files, both names of a renamed one
 * @param {{timeoutMs?: number}} [options] - The time limit
 * @returns {Promise<StepMatch>} `all` if every step must run whole
 */
export async function matchSteps(
  list,
  paths,
  { timeoutMs = TIME_LIMIT_MS } = {}
) {
  if (paths.length > MAX_PATHS) {
    return undecided(list, `More than ${MAX_PATHS} changed files`);
  }
  const worker = new Worker(
    new URL('./check-step-worker.mjs', import.meta.url),
    {
      workerData: { list, paths },
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    }
  );
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  try {
    /** @type {StepMatch} */
    const found = await new Promise(resolve => {
      /**
       * @param {string} reason - Why there is no answer
       * @returns {() => void} Answers that everything runs
       */
      const stop = reason => () => resolve(undecided(list, reason));
      timer = setTimeout(
        stop('Matching the changed files took too long'),
        timeoutMs
      );
      worker.once('message', resolve);
      worker.once('error', stop(FAILED));
      worker.once('exit', stop(FAILED));
    });
    return found;
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}
