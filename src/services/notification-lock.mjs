import { forUpdate, sqlList } from '#store/sql.mjs';

/** @import { ServiceDeps } from './types.d.ts' */

/**
 * Keep grants, links and preferences stable from the final read until the
 * submission starts. Identity changes also lock the person before changing
 * proofs.
 * @param {ServiceDeps} deps - Delivery store
 * @returns {<T>(personId: string, projectIds: string[] | null, start: () =>
 * Promise<T>, digest?: boolean) => Promise<T | undefined>} Runs a submission
 * while its recipient's rows are locked.
 */
export const createNotificationLock =
  ({ store }) =>
  /**
   * @template T
   * @param {string} personId - Recipient
   * @param {string[] | null} projectIds - Projects resolved from scoped grants
   * @param {() => Promise<T>} start - Final authorization and transport start
   * @param {boolean} [digest] - Lock digest delivery preferences as well
   * @returns {Promise<T | undefined>} The started delivery, if authorized
   */
  (personId, projectIds, start, digest = false) =>
    store.tx(async () => {
      if (store.driver === 'postgres') {
        await store.get(
          "SELECT key FROM settings WHERE key = 'messaging' FOR SHARE"
        );
        const person = await store.get(
          `SELECT id FROM people WHERE id = ?${forUpdate(store)}`,
          [personId]
        );
        if (!person) {
          return;
        }
        if (digest) {
          const preferences = await store.get(
            `SELECT key FROM kv WHERE namespace = 'notification-delivery' AND key = ?${forUpdate(store)}`,
            [`person:${personId}`]
          );
          if (!preferences) {
            return;
          }
        }
        if (projectIds?.length) {
          await store.all(
            `SELECT id FROM projects WHERE id IN ${sqlList(projectIds)} FOR SHARE`,
            projectIds
          );
        }
      }
      return start();
    });
