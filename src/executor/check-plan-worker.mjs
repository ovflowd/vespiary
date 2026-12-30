import { once } from 'node:events';
import { parentPort, workerData } from 'node:worker_threads';

import { plan } from './check-selection.mjs';

/** @import { MessagePort } from 'node:worker_threads' */

const daemon = /** @type {MessagePort} */ (parentPort);
/** The daemon reads the modules from Git and has their import graph.
 * @param {string[]} paths - Changed files
 * @returns {Promise<string[]>} Affected tests */
const adapter = async paths => {
  daemon.postMessage({ paths }, []);
  const [tests] = await once(daemon, 'message');
  if (!tests) {
    throw new Error('The import graph gave no answer');
  }
  return tests;
};
const { input, timeoutMs } = workerData;
const result = await plan(input, adapter, timeoutMs);
daemon.postMessage({ result }, []);
// The daemon ends this worker once it has the result. An end of its own could
// arrive together with the result and be taken for no answer.
await once(daemon, 'message');
