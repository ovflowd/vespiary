import { setImmediate } from 'node:timers/promises';

import { forbidden, notFound } from '#core/errors.mjs';
import { toBuffer } from '#store/columns.mjs';

import { decode, openText, requiresReview } from './memory-content.mjs';
import { indexed, remember } from './memory-index.mjs';
/** @import {Entry} from './memory-index.mjs' */
/** @import {ServiceDeps,SettingsService} from './types.d.ts' */
/** @typedef {{actor:string,actorPersonId?:string|null,batch?:{id:string,requested:number},via:string,admin:boolean,projects:string[]|null,person?:string|null,job?:string,sourceJobId?:string,tokenId?:string,proposal?:'agent'|'orchestrator'}} Principal */
/** @import { Input, Memory } from './memory-content.mjs' */
/** @import { Row } from '#store/types.d.ts' */
/** @typedef {ServiceDeps & {settings:SettingsService}} Deps */

/** Only the daemon can mark a token as assigned to a running worker.
 * @param {ServiceDeps} deps - Store
 * @param {string} tokenId - Token minted at launch
 */
export const grant = async ({ store }, tokenId) => {
  await store.run('UPDATE api_tokens SET memory_access=1 WHERE id=?', [
    tokenId,
  ]);
};

/** A user-created token may have the same scope string as a worker.
 * @param {ServiceDeps} deps - Store
 * @param {string|undefined} tokenId - Verified id
 * @returns {Promise<boolean>} Whether the token is live and has memory access.
 */
export const assigned = async ({ store }, tokenId) => {
  if (!tokenId) {
    return false;
  }
  const found = await store.get(
    'SELECT id FROM api_tokens WHERE id=? AND memory_access=1 AND revoked=0',
    [tokenId]
  );
  return Boolean(found);
};

/** Resolve a worker from its issued job token.
 * @param {Deps} deps - Services
 * @param {Principal} caller - Verified identity
 * @returns {Promise<Principal>} The caller narrowed to its job's project, or
 * unchanged without a job.
 */
export const resolve = async (deps, caller) => {
  const { store } = deps;
  if (!caller.job) {
    return caller;
  }
  const job = await store.get(
    'SELECT project_id,requester_id FROM jobs WHERE id=?',
    [caller.job]
  );
  if (!job) {
    throw forbidden('Missing job');
  }
  const trusted = await assigned(deps, caller.tokenId);
  return {
    ...caller,
    proposal: /** @type {const} */ ('agent'),
    projects: [job.project_id],
    sourceJobId: caller.job,
    person: trusted ? job.requester_id : null,
  };
};

/** Limit rows to the projects this caller reads.
 * @param {Pick<Principal,'projects'>} p - Resolved caller
 * @returns {{ clause: string, params: string[] }} SQL clause on `project_id`
 * with its parameters.
 */
const inScope = ({ projects }) => ({
  clause: projects
    ? `project_id IN (${projects.map(() => '?').join(',') || 'NULL'})`
    : '1=1',
  params: projects ?? [],
});

/** Limit a query to the scopes this caller reads. A note with a reviewer may
 * repeat that person's private notes, so nobody else sees it before they accept.
 * @param {Pick<Principal,'person'|'projects'>} p - Resolved caller
 * @returns {{ clause: string, params: (string | null)[] }} SQL clause over
 * `memories` with its parameters.
 */
const readable = p => {
  const projects = inScope(p);
  return {
    clause: `(reviewer_id IS NULL OR reviewer_id=?) AND (scope='shared' OR (scope='person' AND person_id=?) OR (scope='project' AND ${projects.clause}))`,
    params: [p.person ?? null, p.person ?? null, ...projects.params],
  };
};

/** Count the suggestions this caller can accept or discard.
 * @param {ServiceDeps} deps - Store
 * @param {Pick<Principal,'person'|'projects'|'admin'>} p - Verified caller
 * @returns {Promise<number>} Pending notes the caller can decide on.
 */
export const awaitingReview = async ({ store }, p) => {
  const { clause, params } = readable(p);
  const row = await store.get(
    `SELECT count(*) AS n FROM memories WHERE status='pending' AND ${clause}${p.admin ? '' : " AND scope='person'"}`,
    params
  );
  return Number(row?.n);
};

/** Apply ownership before search, counts or export.
 * @param {Deps} deps - Services
 * @param {Principal} p - Resolved caller
 * @param {Input} q - Filters
 * @param {{summary?:boolean, ids?:string[]}} [options] - Select metadata or hydrate a page
 * @returns {Promise<Row[]>} Raw memory rows, newest
 * first.
 */
export const visibleRows = async (deps, p, q, { summary, ids } = {}) => {
  const { store, clock } = deps;
  const { clause, params } = readable(p);
  const clauses = [clause];
  for (const [column, value] of [
    ['id', q.id],
    ['scope', q.scope],
    ['project_id', q.projectId],
    ['status', q.status],
  ]) {
    if (value) {
      clauses.push(`${column}=?`);
      params.push(value);
    }
  }
  if (ids) {
    if (!ids.length) {
      return [];
    }
    clauses.push(`id IN (${ids.map(() => '?').join(',')})`);
    params.push(...ids);
  }
  if (q.jobId) {
    if (p.job && q.jobId !== p.job) {
      throw forbidden('Outside job scope');
    }
    if (p.projects) {
      const job = await store.get('SELECT project_id FROM jobs WHERE id=?', [
        q.jobId,
      ]);
      if (!job || !p.projects.includes(job.project_id)) {
        throw notFound('Job unavailable');
      }
    }
    clauses.push('id IN (SELECT memory_id FROM memory_jobs WHERE job_id=?)');
    params.push(q.jobId);
  }
  if (p.proposal) {
    clauses.push(
      "((status='active' AND (expires_at IS NULL OR expires_at>?)) OR (status='pending' AND author=?))"
    );
    params.push(String(clock.now()), p.actor);
  }
  if (summary) {
    return store.all(
      `SELECT id,tag,scope,status,project_id,person_id,reviewer_id,created_at,expires_at FROM memories WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC,id DESC`,
      params
    );
  }
  // A shared note can come from a job in a project this caller cannot open.
  const source = inScope(p);
  const rows = await store.all(
    `SELECT m.*, (SELECT label FROM api_tokens WHERE id=substr(m.author,7)) AS author_label, (SELECT title FROM jobs WHERE id=m.source_job_id AND ${source.clause}) AS source_job_title, (SELECT name FROM projects WHERE id=m.project_id) AS project_name, (SELECT count(*) FROM memory_jobs WHERE memory_id=m.id) AS uses, (SELECT count(*) FROM memory_versions WHERE memory_id=m.id) AS versions FROM memories m WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC,id DESC`,
    [...source.params, ...params]
  );
  return rows;
};

/** Look up only rows just authorized in SQL. On a cold start open a bounded
 * group at a time, letting lease timers run between groups.
 * @param {Deps} deps - Services
 * @param {Principal} p - Caller
 * @param {Input} q - Selection
 * @param {boolean} [tolerant] - Skip unreadable duplicate candidates
 * @returns {Promise<{row:Row,entry:Entry,scope:Memory['scope'],projectId:any,status:Memory['status'],tags:string[]}[]>} Current selection
 */
export const selection = async (deps, p, q, tolerant = false) => {
  const rows = await visibleRows(deps, p, q, { summary: true });
  /** @type {Map<string,Entry>} */
  const entries = new Map();
  const missing = [];
  for (const row of rows) {
    const entry = indexed(deps, row);
    if (entry) {
      entries.set(row.id, entry);
    } else {
      missing.push(row.id);
    }
  }
  for (let i = 0; i < missing.length; i += 32) {
    await setImmediate();
    const group = await visibleRows(deps, p, q, {
      ids: missing.slice(i, i + 32),
    });
    for (const row of group) {
      try {
        const opened = openText(deps, row, row.id);
        entries.set(
          row.id,
          remember(deps, row, opened.value, requiresReview(opened))
        );
      } catch (error) {
        if (!tolerant) {
          throw error;
        }
      }
    }
  }
  return matching(rows, entries, q);
};

/** Match only the exact seals from the original selection.
 * @param {Row[]} rows - Authorized metadata
 * @param {Map<string,Entry>} entries - Derived fields
 * @param {Input} q - Filters
 * @returns {{row:Row,entry:Entry,scope:Memory['scope'],projectId:any,status:Memory['status'],tags:string[]}[]} Matches
 */
const matching = (rows, entries, q) => {
  const search = q.search?.toLowerCase();
  const results = [];
  for (const row of rows) {
    const entry = entries.get(row.id);
    if (
      entry &&
      entry.seal.equals(toBuffer(row.tag)) &&
      (!search || entry.search.includes(search)) &&
      q.tags?.every(tag => entry.tags.includes(tag)) !== false
    ) {
      results.push({
        row,
        entry,
        scope: row.scope,
        projectId: row.project_id,
        status: row.status,
        tags: entry.tags,
      });
    }
  }
  return results;
};

/** Decode only records visible to this caller.
 * @param {Deps} deps - Services
 * @param {Principal} p - Resolved caller
 * @param {Input} q - Filters
 * @returns {Promise<ReturnType<typeof decode>[]>} Decoded notes matching the
 * search and tags.
 */
export const read = async (deps, p, q) => {
  const rows = await visibleRows(deps, p, q);
  const items = [];
  for (const row of rows) {
    if (items.length && items.length % 32 === 0) {
      await setImmediate();
    }
    items.push(decode(deps, row));
  }
  return items.filter(
    m =>
      (!q.search ||
        `${m.title} ${m.body}`
          .toLowerCase()
          .includes(q.search.toLowerCase())) &&
      q.tags?.every(tag => m.tags.includes(tag)) !== false
  );
};

/** Include descendants already queued before the disclosure.
 * @param {ServiceDeps} deps - Store
 * @param {string} jobId - Recipient
 * @param {string} personId - Owner of the personal context
 */
export const markPersonal = async ({ store, clock }, jobId, personId) => {
  await store.run(
    `WITH RECURSIVE affected(id) AS (
         SELECT id FROM jobs WHERE id=?
         UNION SELECT j.id FROM jobs j JOIN affected a ON j.parent_id=a.id
       )
       INSERT INTO job_personal_context
       SELECT id,?,? FROM affected WHERE true ON CONFLICT DO NOTHING`,
    [jobId, personId, clock.now()]
  );
};

/** Keep the disclosure independent of a note's lifetime.
 * @param {Deps} deps - Services
 * @param {Principal} p - Caller
 * @param {Memory[]} items - Returned notes
 */
export const trackPersonal = async (deps, p, items) => {
  if (p.job && p.person && items.some(item => item.scope === 'person')) {
    await markPersonal(deps, p.job, p.person);
  }
};
