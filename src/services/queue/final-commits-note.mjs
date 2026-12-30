import { fromJson, toJson } from '#store/columns.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { LeaseRequest, QueueDeps } from '../types.d.ts' */

/**
 * Notes that the leasing node writes the job's final commits itself. A job
 * leased before the update has no such note and still signs its own.
 *
 * @param {QueueDeps} deps - The store
 * @param {LeaseRequest} request - The lease request
 * @param {Row | undefined} row - The leased job
 * @returns {Promise<Row>} The job, with the note unless a satellite runs it
 */
export const noteFinalCommits = async ({ store }, request, row) => {
  const leased = /** @type {Row} */ (row);
  if (request.noFileProjects || leased.mode !== 'rw') {
    return leased;
  }
  const metadata = fromJson(leased.metadata, {});
  metadata.finalCommits = { ...metadata.finalCommits, node: request.nodeId };
  leased.metadata = toJson(metadata);
  await store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
    leased.metadata,
    leased.id,
  ]);
  return leased;
};
