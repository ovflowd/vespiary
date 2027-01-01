import { AsyncLocalStorage } from 'node:async_hooks';

/** @type {AsyncLocalStorage<{ open: boolean, writing: number, cached?: boolean }>} */
const scope = new AsyncLocalStorage();

/**
 * Runs what only shows something, such as a page. A SQLite store may answer
 * its reads beside a transaction that has not ended, from what was saved
 * before it. Whatever decides or changes something must not run in here.
 *
 * @template T
 * @param {(end: () => void) => T} fn - The work, given what to call once the
 * page is answered: work it left running then reads like any other
 * @returns {T} What `fn` returned
 */
export const readForPage = fn => {
  const page = { open: true, writing: 0 };

  return scope.run(page, fn, () => {
    page.open = false;
  });
};

/**
 * Runs a read in line with the writes even for a page, because more than the
 * page uses what it finds, such as a cache.
 *
 * @template T
 * @param {() => T} fn - The read
 * @returns {T} What `fn` returned
 */
export const readInLine = fn => scope.run({ open: false, writing: 0 }, fn);

/**
 * Whether the caller only reads for a page.
 *
 * @returns {boolean} True until the page is answered, but not while a write of
 * its own is under way
 */
export const isPageRead = () => {
  const page = scope.getStore();

  return page?.open === true && page.writing === 0;
};

/**
 * Runs a write or a transaction of whoever calls. Until it is saved, the reads
 * of a page that made it wait in line behind it: a reading thread could answer
 * before it, also where nobody waited for the write.
 *
 * @template T
 * @param {() => Promise<T>} fn - The write
 * @returns {Promise<T>} What `fn` returned
 */
export const whileWriting = async fn => {
  const page = scope.getStore();

  if (!page) {
    return fn();
  }

  page.writing += 1;

  try {
    const result = await fn();

    return result;
  } finally {
    page.writing -= 1;
  }
};

/**
 * Lets the reads of the page being answered come from the read cache.
 *
 * @returns {void}
 */
export const cachePage = () => {
  const page = scope.getStore();

  if (page) {
    page.cached = true;
  }
};

/**
 * The page whose read may be answered from memory: one that `cachePage` named,
 * while it is a page read.
 *
 * @returns {object | undefined} It, one for each request
 */
export const cachingPage = () => {
  const page = scope.getStore();

  return page?.cached && isPageRead() ? page : undefined;
};
