import { once } from 'node:events';
import { Worker } from 'node:worker_threads';

/** @import {Adapter,Inputs,Shadow} from './check-selection.mjs' */

/** A worker limits CPU time even if parsing a module never returns. It builds
 * the graph once and answers one question at a time.
 * @param {Map<string,string>} sources - Verified immutable sources
 * @returns {AsyncDisposable & {ask:(paths:string[],timeoutMs:number)=>Promise<string[]>}} Affected tests, none in doubt. It throws without an answer in time or memory */
export function graphWorker(sources) {
  const worker = new Worker(new URL('./check-worker.mjs', import.meta.url), {
    workerData: sources,
    resourceLimits: { maxOldGenerationSizeMb: 256 },
  });
  // A failed worker exits, which answers every question.
  worker.on('error', () => {});
  /** @type {Promise<[]>} */
  const ended = new Promise(resolve => {
    worker.once('exit', () => resolve([]));
  });
  return {
    /** @param {string[]} paths - Changed files
     * @param {number} timeoutMs - Ends the worker after it
     * @returns {Promise<string[]>} Affected tests */
    ask: async (paths, timeoutMs) => {
      const timer = setTimeout(
        () => void worker.terminate(),
        Math.max(1, timeoutMs)
      );
      try {
        worker.postMessage(paths, []);
        const [tests] = await Promise.race([once(worker, 'message'), ended]);
        if (!tests) {
          throw new Error('The import graph gave no answer');
        }
        return tests;
      } finally {
        clearTimeout(timer);
      }
    },
    /** @returns {Promise<void>} Ends the worker, also while it works */
    [Symbol.asyncDispose]: async () => {
      await worker.terminate();
    },
  };
}

/** Reading the modules takes up to 30 seconds of it. */
const PLAN_MS = 45_000;
/** The rules and the paths come from jobs, so matching them gets a worker and a
 * deadline of its own too. The daemon goes on meanwhile.
 * @param {Inputs} input - Pinned trees and settings
 * @param {Adapter} adapter - Import graph
 * @returns {Promise<Shadow>} It throws without an answer in time or memory */
export async function planAside(input, adapter) {
  const url = new URL('./check-plan-worker.mjs', import.meta.url);
  const worker = new Worker(url, {
    workerData: { input, timeoutMs: PLAN_MS },
    resourceLimits: { maxOldGenerationSizeMb: 256 },
  });
  // A failed worker exits, which answers every question.
  worker.on('error', () => {});
  /** @type {Promise<[]>} */
  const ended = new Promise(resolve => {
    worker.once('exit', () => resolve([]));
  });
  /** @param {string[]} paths - Changed files
   * @returns {Promise<string[]|null>} Affected tests, null without an answer */
  const answer = async paths => {
    try {
      const tests = await adapter(paths);
      return tests;
    } catch {
      return null;
    }
  };
  const timer = setTimeout(() => void worker.terminate(), PLAN_MS);
  try {
    for (;;) {
      const [message] = await Promise.race([once(worker, 'message'), ended]);
      if (!message) {
        throw new Error('The check rules gave no answer');
      }
      if (message.result) {
        return message.result;
      }
      const tests = await Promise.race([answer(message.paths), ended]);
      worker.postMessage(tests, []);
    }
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}
