import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createStoreFilesWatch, storeFilesProblem } from '../files-watch.mjs';

/** @import { Logger } from 'pino' */
/** @import { Store, StoreFileHealth } from '../types.d.ts' */

/**
 * A store whose files read as each answer in turn, the last one for good.
 *
 * @param {(StoreFileHealth | null)[]} answers
 * @returns {Store}
 */
const storeAnswering = answers =>
  /** @type {Store} */ (
    /** @type {unknown} */ ({
      inspectFiles: async () =>
        answers.length > 1 ? answers.shift() : answers[0],
    })
  );

/**
 * A log that keeps its errors.
 *
 * @returns {{ log: Logger; errors: { fields: object; text: string; }[]; }}
 */
const recordingLog = () => {
  /** @type {{ fields: object, text: string }[]} */
  const errors = [];
  const log = /** @type {Logger} */ (
    /** @type {unknown} */ ({
      /**
       * @param {object} fields
       * @param {string} text
       * @returns {number}
       */
      error: (fields, text) => errors.push({ fields, text }),
    })
  );

  return { log, errors };
};

describe("the check of the store's files", () => {
  it('fails on a deleted file before it warns on a missing lock', () => {
    const both = storeFilesProblem({
      deleted: ['vespiary.db-wal'],
      unlocked: ['vespiary.db-shm'],
    });
    const unlocked = storeFilesProblem({
      deleted: [],
      unlocked: ['vespiary.db', 'vespiary.db-shm'],
    });

    assert.equal(both?.level, 'fail');
    assert.match(String(both?.text), /vespiary\.db-wal, deleted under it/);
    assert.equal(unlocked?.level, 'warn');
    assert.match(
      String(unlocked?.text),
      /no SQLite lock on vespiary\.db, vespiary\.db-shm.*Restart the daemon/
    );
    assert.equal(storeFilesProblem({ deleted: [], unlocked: [] }), null);
  });

  it('logs each new problem once, and nothing while the files are fine or unknown', async () => {
    const { log, errors } = recordingLog();
    const unlocked = { deleted: [], unlocked: ['vespiary.db-shm'] };
    const check = createStoreFilesWatch(
      storeAnswering([
        null,
        { deleted: [], unlocked: [] },
        unlocked,
        unlocked,
        { deleted: ['vespiary.db-wal'], unlocked: ['vespiary.db-shm'] },
      ]),
      log
    );

    for (let tick = 0; tick < 6; tick++) {
      await check();
    }

    assert.deepEqual(
      errors.map(({ fields }) => fields),
      [
        unlocked,
        { deleted: ['vespiary.db-wal'], unlocked: ['vespiary.db-shm'] },
      ]
    );
  });
});
