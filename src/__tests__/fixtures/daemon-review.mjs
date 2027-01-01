import { fromJson, toJson } from '#store/columns.mjs';

/** @import { TestServices } from '#test/types.d.ts' */

/** Stands in for a review the daemon queued, where a fixture has no review
 * loop to queue one: only those count on their own.
 * @param {TestServices['store']} store - Job store
 * @param {string} id - Review a test queued as a person */
export async function asDaemonReview(store, id) {
  const row = await store.get('SELECT metadata FROM jobs WHERE id=?', [id]);
  const metadata = fromJson(row?.metadata, {});
  delete metadata.byHand;
  await store.run('UPDATE jobs SET metadata=? WHERE id=?', [
    toJson(metadata),
    id,
  ]);
}
