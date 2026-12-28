import { parentPort, workerData } from 'node:worker_threads';

import { affected } from './node-es-modules.mjs';
parentPort?.postMessage(
  affected(workerData.paths, workerData.sources)?.test ?? [],
  []
);
