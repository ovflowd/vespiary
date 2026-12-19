import { whereClause } from './utils.mjs';

/** @import { ServiceDeps } from './types.d.ts' */

/**
 * @typedef {{status?: 'open'|'closed', limit?:number, offset?:number, before?:string, personId?:string, holder?:string}} RequestQuery
 */

/** @param {RequestQuery} query - Visibility and status filters */
export const requestFilter = query =>
  whereClause([
    query.status && ['status = ?', query.status],
    query.personId && ['person_id = ?', query.personId],
    query.before && ['id < ?', query.before],
    query.holder && [
      `NOT EXISTS (SELECT 1 FROM leases l WHERE l.name = 'orchestrator.claim:request:' || requests.id AND l.holder <> ?)`,
      query.holder,
    ],
  ]);

/**
 * @param {ServiceDeps} deps - Store
 * @param {RequestQuery} query - All matches before paging
 */
export const countMatching = async ({ store }, query) => {
  const { where, params } = requestFilter({ ...query, before: undefined });
  const row = await store.get(
    `SELECT COUNT(*) AS n FROM requests ${where}`,
    params
  );
  return Number(row?.n ?? 0);
};
