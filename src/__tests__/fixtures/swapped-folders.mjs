import { once } from 'node:events';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

/** Trades the names of a folder and a link until the thread ends. */
const SWAP = `
  const { renameSync } = require('node:fs');
  const { parentPort, workerData } = require('node:worker_threads');
  const move = (from, to) => {
    try {
      renameSync(from, to);
    } catch {}
  };
  parentPort.postMessage('ready');
  for (;;) {
    for (const [folder, link] of workerData) {
      move(folder, folder + '-');
      move(link, folder);
      move(folder + '-', link);
    }
  }
`;

/**
 * Fills a folder with full subfolders, each of which another thread keeps
 * replacing by a link and putting back, like a job that runs on while the
 * daemon deletes its files.
 *
 * @param {string} dir - The folder
 * @param {string} target - Where the links lead
 * @returns {Promise<AsyncDisposable>} Ends the thread
 */
export const swapFolders = async (dir, target) => {
  /** @type {[string, string][]} */
  const pairs = [];
  for (let n = 0; n < 40; n++) {
    const folder = join(dir, `folder-${n}`);
    await mkdir(join(folder, 'nested'), { recursive: true });
    for (let file = 0; file < 5; file++) {
      await writeFile(join(folder, `file-${file}`), '');
    }

    const link = join(dir, `link-${n}`);
    await symlink(target, link);
    pairs.push([folder, link]);
  }

  const worker = new Worker(SWAP, { eval: true, workerData: pairs });
  await once(worker, 'message');

  return {
    [Symbol.asyncDispose]: async () => {
      await worker.terminate();
    },
  };
};
