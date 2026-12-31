import { AsyncLocalStorage } from 'node:async_hooks';

import { invalid } from '#core/errors.mjs';

/** @import { Store } from '#store/types.d.ts' */
/** @import { Person, ServiceDeps } from './types.d.ts' */

/**
 * Lowercases a name for comparing names and aliases.
 *
 * @param {string} name - A name or alias
 * @returns {string} The key
 */
export const nameKey = name => name.trim().toLowerCase();

/**
 * The check of the request's caller, how many write statements it has run and
 * whether one of them is committed.
 *
 * @type {AsyncLocalStorage<{ check: () => Promise<void>, writes: number,
 * wrote: boolean }>}
 */
const writeCaller = new AsyncLocalStorage();

/**
 * Runs the rest of a request with the check of its caller, which its first
 * write and every `lockPeople` in it then make.
 *
 * @param {() => Promise<void>} check - Throws once the caller lost access
 * @param {() => void} next - The rest of the request
 * @returns {void}
 */
export const asCaller = (check, next) =>
  writeCaller.run({ check, writes: 0, wrote: false }, next);

/**
 * Runs one of a request's many changes that do not depend on one another. Its
 * first write checks the caller again, so a long batch ends with their access.
 *
 * @template T
 * @param {() => Promise<T>} work - The change
 * @returns {Promise<T>} What it returned
 */
export const asCallerAgain = work => {
  const caller = writeCaller.getStore();

  return caller
    ? writeCaller.run({ check: caller.check, writes: 0, wrote: false }, work)
    : work();
};

/**
 * Runs what follows from a committed change as the server's own work: the
 * change may have been to its caller's access.
 *
 * @template T
 * @param {() => T} work - The work
 * @returns {T} What it returned
 */
export const asServer = work => writeCaller.exit(work);

/**
 * Serializes changes to people and to who may sign in. Names, aliases and identities are unique only
 * through the checks below, and PostgreSQL's READ COMMITTED would let two
 * concurrent writes both pass them; sqlite's BEGIN IMMEDIATE already
 * serializes writers. Call it first inside the transaction: holding it, the
 * caller of a request is read again, so no write outlives their access.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<void>}
 */
export const lockPeople = async ({ store }) => {
  if (store.driver === 'postgres') {
    await store.get(
      "SELECT pg_advisory_xact_lock(hashtext('vespiary.people'))"
    );
  }

  await writeCaller.getStore()?.check();
};

/**
 * Runs `fn` while nobody else changes people, in one transaction, for work that
 * adds what is missing and must not run twice at once. Holds because of
 * `lockPeople`, the first lock of all.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @returns {<T>(fn: () => Promise<T>) => Promise<T>} Returns what `fn` returned
 */
export const aloneIn = deps => fn =>
  deps.tx.run(async () => {
    await lockPeople(deps);

    return fn();
  });

/** A statement that changes rows. */
const WRITE = /^\s*(?:INSERT|UPDATE|DELETE)\b/i;

/**
 * @returns {ReturnType<(typeof writeCaller)['getStore']>} The caller still to
 * check, having written nothing yet
 */
const unchecked = () => {
  const caller = writeCaller.getStore();

  return caller && !caller.wrote ? caller : undefined;
};

/**
 * The store as the services use it: a request's first write checks its caller
 * again, in the write's own transaction, so it cannot outlive access that
 * ended since the request was let in. Only the first: later ones may follow a
 * change the request made to that very access, and a refusal between two of
 * them would leave its work half done.
 *
 * @param {Store} store - The store
 * @returns {Store} The same store, with the check
 */
export const checkedWrites = store => {
  /** @type {Store['tx']} */
  const tx = async (fn, options) => {
    const caller = unchecked();

    if (!caller || store.inTx()) {
      return store.tx(fn, options);
    }

    const before = caller.writes;
    const result = await store.tx(async db => {
      // What the check reads or writes is its own.
      await writeCaller.exit(() => caller.check());

      return fn(db);
    }, options);
    // A transaction that only read has changed nothing yet.
    caller.wrote ||= caller.writes > before;

    return result;
  };

  /**
   * A query method that checks first when its statement writes.
   *
   * @template {'all' | 'get' | 'run'} M
   * @param {M} method - Which of the store's, looked up at each call
   * @returns {Store[M]} The checked one
   */
  const checked = method =>
    /** @type {Store[M]} */ (
      /**
       * @param {string} sql - The statement
       * @param {Parameters<Store['run']>[1]} [params] - Its parameters
       * @returns {Promise<unknown>} As the store's method
       */
      (sql, params) => {
        const caller = WRITE.test(sql) ? unchecked() : undefined;

        if (!caller) {
          return store[method](sql, params);
        }

        /** @returns {ReturnType<Store[M]>} The statement, counted */
        const write = () => {
          caller.writes += 1;

          return /** @type {ReturnType<Store[M]>} */ (
            store[method](sql, params)
          );
        };

        return store.inTx() ? write() : tx(write);
      }
    );

  // Everything else is the store's own, also what it inherits.
  return Object.assign(Object.create(store), {
    tx,
    all: checked('all'),
    get: checked('get'),
    run: checked('run'),
  });
};

/**
 * One statement that changes who may sign in, in its own transaction.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @param {string} sql - The statement
 * @param {string} value - Its one parameter
 * @returns {ReturnType<ServiceDeps['store']['run']>} What it changed
 */
export const runLocked = (deps, sql, value) =>
  deps.tx.run(async () => {
    await lockPeople(deps);

    return deps.store.run(sql, [value]);
  });

/**
 * Rejects permissions naming a project that does not exist, so a typo never
 * silently narrows (or seems to widen) what someone may do. Projects the
 * person was already scoped to pass even when deleted since, so an unrelated
 * edit does not fail on them.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Person['permissions']} permissions - The permissions to store
 * @param {Person['permissions']} [stored] - The permissions stored now
 * @returns {Promise<void>}
 */
export const assertProjectsKnown = async ({ store }, permissions, stored) => {
  const kept = new Set(stored?.projects ?? []);
  const added = (permissions?.projects ?? []).filter(name => !kept.has(name));

  if (added.length === 0) {
    return;
  }

  const rows = await store.all('SELECT id, name FROM projects');
  const known = new Set(rows.flatMap(row => [row.id, row.name]));
  const missing = added.filter(name => !known.has(name));

  if (missing.length > 0) {
    throw invalid(`unknown project ${missing.join(', ')}`);
  }
};
