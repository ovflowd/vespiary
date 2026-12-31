// Work on a task added from an issue, whose words anybody may have written.
// The mark stays on all work that continues it, so that its job reads them as
// untrusted data and the orchestrator leaves its landing to a person.

import { fromJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import { lineageSources } from '../queue/self-started.mjs';

/** @import { Actor, QueueDeps } from '../types.d.ts' */
/**
 * Start of a task added from an issue says so.
 *
 * @typedef {Actor & { issueTask?: boolean }} Starter
 */

/** Only Vespiary sets the mark: what a caller sends is dropped.
 * @param {QueueDeps} deps - Transaction
 * @param {Parameters<typeof lineageSources>[0]} data - New job
 * @param {Starter} actor - Who queues it */
export const keepIssueWork = async ({ store }, data, actor) => {
  const { metadata } = data;
  delete metadata.issueTask;

  if (actor.issueTask) {
    metadata.issueTask = true;

    return;
  }

  const sources = lineageSources(data, actor.by);

  if (sources.length === 0) {
    return;
  }

  const rows = await store.all(
    `SELECT metadata FROM jobs WHERE id IN ${sqlList(sources)}`,
    sources
  );

  if (rows.some(row => fromJson(row.metadata, {}).issueTask === true)) {
    metadata.issueTask = true;
  }
};
