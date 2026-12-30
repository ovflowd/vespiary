import { parentPort, workerData } from 'node:worker_threads';

import { affected } from './node-es-modules.mjs';

// One graph serves every question about the same sources.
const cache = {};
/** @param {string[]} paths - Changed files
 * @returns {string[]} Affected tests, none when everything has to run */
function answer(paths) {
  try {
    return affected(paths, workerData, cache)?.test ?? [];
  } catch {
    // Sources nobody can follow. Only silence means that there is no answer.
    return [];
  }
}
parentPort?.on('message', paths => {
  parentPort?.postMessage(answer(paths), []);
});
