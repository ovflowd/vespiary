import { z } from 'zod';

import { sqlList, whereClause } from '#store/sql.mjs';

/** @import { ServiceDeps } from './types.d.ts' */
/** @typedef {z.infer<typeof requestGroup>} Group */
/** @typedef {{group?:Group,waitingOn?:'agent'|'human'|'none',status?: 'open'|'closed', limit?:number, offset?:number, before?:string, personId?:string, exceptPersonId?:string, holder?:string, dmReader?:string|null,ids?:string[],activeSince?:number}} RequestQuery */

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

/**
 * Leaves out the private chat requests of everybody but the reader.
 *
 * @param {string | null} reader - A person id, or null for no person
 * @returns {[string, string | null]} The condition and its parameter
 */
export const readableChats = reader => [
  "(chat_kind IS NULL OR chat_kind <> 'dm' OR person_id = ?)",
  reader,
];

/** Keeps the cursor comparison aligned with the queue's sort order.
 * @param {Group} [group] - Queue being paged
 * @returns {boolean} True for queues worked from the oldest entry.
 */
export const oldestFirst = group =>
  group === 'human' || group === 'agent' || group === 'waiting';

/**
 * @param {RequestQuery} query - Visibility and status filters
 * @returns {ReturnType<typeof whereClause>} The WHERE clause and its
 * parameters.
 */
export const requestFilter = query =>
  whereClause([
    query.ids && [`id IN ${sqlList(query.ids)}`, ...query.ids],
    query.group && [groups[query.group]],
    query.waitingOn && ['waiting_on = ?', query.waitingOn],
    query.status && ['status = ?', query.status],
    query.personId && ['person_id = ?', query.personId],
    query.dmReader !== undefined && readableChats(query.dmReader),
    query.activeSince !== undefined && [
      "(status = 'open' OR updated_at >= ?)",
      query.activeSince,
    ],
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
 * @returns {Promise<number>} The number of matching requests.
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
 * @returns {Promise<number>} The total across all pages.
 */
export const countMatching = ({ store }, query) =>
  countRequests(store, requestFilter({ ...query, before: undefined }));

/** Count visible conversations by queue. Waiting includes both human and agent queues.
 * @param {ServiceDeps} deps - Store
 * @param {string} [personId] - Restricted poster
 * @param {string | null} [dmReader] - Whose private chats to count
 * @returns {Promise<{ waiting: number, human: number, agent: number, answered:
 * number, closed: number }>} A count for each queue.
 */
export const countGroups = async ({ store }, personId, dmReader) => {
  const { where, params } = requestFilter({ personId, dmReader });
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
