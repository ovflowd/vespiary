import { z } from 'zod';

import { whereClause } from '#store/sql.mjs';

/** @import { ServiceDeps } from './types.d.ts' */
/** @typedef {z.infer<typeof requestGroup>} Group */
/** @typedef {{group?:Group,waitingOn?:'agent'|'human'|'none',status?: 'open'|'closed', limit?:number, offset?:number, before?:string, personId?:string, exceptPersonId?:string, holder?:string}} RequestQuery */

export const requestGroup = z.enum([
  'waiting',
  'human',
  'agent',
  'answered',
  'closed',
]);
const answered =
  "waiting_on = 'none' AND (status = 'open' OR COALESCE(close_reason, '') IN ('auto','answered','approved','denied','expired'))";
const groups = {
  waiting: "waiting_on IN ('human','agent')",
  human: "waiting_on = 'human'",
  agent: "waiting_on = 'agent'",
  answered,
  closed: `status = 'closed' AND NOT (${answered})`,
};

/**
 * A request somebody else than a person wrote. What a program of theirs asked
 * with a token counts too: nobody else may be there to answer it.
 */
export const WRITTEN_BY_OTHERS =
  "(person_id IS NULL OR person_id <> ? OR source NOT IN ('chat', 'web'))";

/** Keeps the cursor comparison aligned with the queue's sort order.
 * @param {Group} [group] - Queue being paged
 */
export const oldestFirst = group =>
  group === 'human' || group === 'agent' || group === 'waiting';

/** @param {RequestQuery} query - Visibility and status filters */
export const requestFilter = query =>
  whereClause([
    query.group && [groups[query.group]],
    query.waitingOn && ['waiting_on = ?', query.waitingOn],
    query.status && ['status = ?', query.status],
    query.personId && ['person_id = ?', query.personId],
    query.exceptPersonId && [WRITTEN_BY_OTHERS, query.exceptPersonId],
    query.before && [
      oldestFirst(query.group) ? 'id > ?' : 'id < ?',
      query.before,
    ],
    query.holder && [
      `NOT EXISTS (SELECT 1 FROM leases l WHERE l.name = 'orchestrator.claim:request:' || requests.id AND l.holder <> ?)`,
      query.holder,
    ],
  ]);

/** Counts rows for a fully constructed request filter.
 * @param {ServiceDeps['store']} store - Store
 * @param {ReturnType<typeof whereClause>} filter - SQL and parameters
 */
export const countRequests = async (store, { where, params }) => {
  const row = await store.get(
    `SELECT COUNT(*) AS n FROM requests ${where}`,
    params
  );
  return Number(row?.n ?? 0);
};

/** Counts all matches before paging.
 * @param {ServiceDeps} deps - Store
 * @param {RequestQuery} query - Visibility and status filters
 */
export const countMatching = ({ store }, query) =>
  countRequests(store, requestFilter({ ...query, before: undefined }));

/** Count visible conversations by queue. Waiting includes both human and agent queues.
 * @param {ServiceDeps} deps - Store
 * @param {string} [personId] - Restricted poster
 */
export const countGroups = async ({ store }, personId) => {
  const { where, params } = requestFilter({ personId });
  const select = Object.entries(groups).map(
    ([name, sql]) => `COUNT(CASE WHEN ${sql} THEN 1 END) AS ${name}`
  );
  const row = await store.get(
    `SELECT ${select.join(', ')} FROM requests ${where}`,
    params
  );
  return {
    waiting: Number(row?.waiting ?? 0),
    human: Number(row?.human ?? 0),
    agent: Number(row?.agent ?? 0),
    answered: Number(row?.answered ?? 0),
    closed: Number(row?.closed ?? 0),
  };
};
