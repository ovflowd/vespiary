// Work that Vespiary started by itself, without anybody asking for it. The mark
// stays on all work that continues it, so the merge queue knows it when it
// lands.

import { fromJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import { KEEPER } from '../review/followup-rules.mjs';

/** @import { Actor, QueueDeps } from '../types.d.ts' */

/** Creators that start such work. */
const ITSELF = new Set([KEEPER]);

/** @param {{createdBy:string,metadata:Record<string,unknown>}} job - Stored job
 * @returns {boolean} Whether nobody asked for its work */
export const startedByItself = ({ createdBy, metadata }) =>
  ITSELF.has(createdBy) ||
  metadata.selfStarted === true ||
  // Nobody asked for a CI repair either, nor for what continues one.
  metadata.ciRepairWork === true;

/** @param {{parentId?:string|null,parent?:string,followUpOf?:string,metadata:Record<string,unknown>}} data - New job
 * @param {string} by - Who queues it
 * @returns {string[]} The jobs it comes from: whose agent asked for it, and
 * what it continues, repeats or fixes */
export const lineageSources = (data, by) =>
  [
    by.startsWith('job:') ? by.slice('job:'.length) : undefined,
    data.parentId,
    data.parent,
    data.followUpOf,
    data.metadata.rerunOf,
    data.metadata.fixOf,
  ].filter(id => typeof id === 'string');

/** Only Vespiary sets the mark: what a caller sends is dropped. A job of
 * another project counts too, as its agent may start work anywhere.
 * @param {QueueDeps} deps - Transaction
 * @param {Parameters<typeof lineageSources>[0]} data - New job
 * @param {Actor} actor - Who queues it */
export async function keepSelfStarted({ store }, data, actor) {
  const { metadata } = data;
  const { by } = actor;
  delete metadata.selfStarted;
  if (actor.selfStarted || ITSELF.has(by)) {
    metadata.selfStarted = true;
    return;
  }
  const sources = lineageSources(data, by);
  if (!sources.length) {
    return;
  }
  const rows = await store.all(
    `SELECT created_by, metadata FROM jobs WHERE id IN ${sqlList(sources)}`,
    sources
  );
  const marked = rows.some(row =>
    startedByItself({
      createdBy: String(row.created_by),
      metadata: fromJson(row.metadata, {}),
    })
  );
  if (marked) {
    metadata.selfStarted = true;
  }
}
