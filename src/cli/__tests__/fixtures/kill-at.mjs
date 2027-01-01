/**
 * Preloaded into a `vespiary` command: kills the process, as `kill -9` does,
 * before the step `KILL_AT` counts to. A step is what changes a file name or
 * commits a transaction, and a commit counts again once it is through. Those
 * on a throwaway copy, one for each migration, do not count.
 */
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import threads from 'node:worker_threads';

import { Client } from 'pg';

const at = Number(process.env.KILL_AT);
let steps = 0;

/**
 * @returns {void}
 */
const step = () => {
  steps += 1;

  if (steps === at) {
    process.kill(process.pid, 'SIGKILL');
  }
};

const promises = /** @type {Record<string, any>} */ (fs);
for (const name of ['rename', 'link', 'rm']) {
  const real = promises[name];
  /**
   * @param {...unknown} args - As for the real one
   * @returns {unknown} What it returns
   */
  promises[name] = (...args) => {
    step();

    return real(...args);
  };
}
syncBuiltinESMExports();

// SQLite commits on a thread of the store. Both steps are counted here, on the
// thread that asks and hears the answer.
const { Worker } = threads;
threads.Worker = class extends Worker {
  #path;

  /**
   * @param {URL} program - As for the real one
   * @param {any} options - As for the real one
   */
  constructor(program, options) {
    super(program, options);
    this.#path = options?.workerData?.path ?? ':memory:';
  }

  /**
   * @param {any} question - What the thread is asked
   * @returns {void}
   */
  postMessage(question) {
    const copy = this.#path === ':memory:' || this.#path.includes('/run/');

    if (copy || question.sql !== 'COMMIT') {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin
      super.postMessage(question);

      return;
    }

    step();
    /** @param {{ id: number }} answer - What the thread sent */
    const heard = answer => {
      if (answer.id === question.id) {
        this.off('message', heard);
        step();
      }
    };
    // Ahead of who asked, who goes on once it hears.
    this.prependListener('message', heard);
    // oxlint-disable-next-line unicorn/require-post-message-target-origin
    super.postMessage(question);
  }
};
syncBuiltinESMExports();

const client = /** @type {any} */ (Client.prototype);
const { query } = client;
/**
 * @param {...any} args - As for the real one
 * @returns {unknown} What it returns
 */
client.query = function (...args) {
  const [request] = args;

  if ((request?.text ?? request) !== 'COMMIT') {
    return query.apply(this, args);
  }

  step();

  return (async () => {
    const result = await query.apply(this, args);
    step();

    return result;
  })();
};
