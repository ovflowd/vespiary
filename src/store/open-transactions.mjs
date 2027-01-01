import { AsyncLocalStorage } from 'node:async_hooks';

/** @type {AsyncLocalStorage<{ open: boolean }>} */
const scope = new AsyncLocalStorage();

/**
 * Whether the caller runs inside a transaction of any store of this process.
 * What must never wait in one asks this, without having the store at hand.
 *
 * @returns {boolean} True until the transaction body settled
 */
export const inOpenTransaction = () => scope.getStore()?.open === true;

/**
 * Runs the body of a transaction, so `inOpenTransaction` answers for it.
 *
 * @template T
 * @param {() => Promise<T>} body - The transaction body
 * @returns {Promise<T>} What `body` returned
 */
export const markTransaction = async body => {
  const mark = { open: true };
  try {
    const result = await scope.run(mark, body);

    return result;
  } finally {
    // Work the body started and left running no longer holds anything up.
    mark.open = false;
  }
};
