import { parentPort, workerData } from 'node:worker_threads';

import { matchPaths } from './check-step-globs.mjs';

// A port of a thread has no origin to name.
// oxlint-disable-next-line unicorn/require-post-message-target-origin
parentPort?.postMessage(matchPaths(workerData.list, workerData.paths));
