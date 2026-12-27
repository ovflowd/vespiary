import { forbidden, invalid } from '#core/errors.mjs';

import { read } from './memory-access.mjs';
import { rankContext } from './memory-content.mjs';
import { similarities } from './memory-embeddings.mjs';

/** @import {Principal,Deps} from './memory-access.mjs' */
/** @import { Input, Memory } from './memory-content.mjs' */

/** Select job context without recording retrieval or changing the job prompt.
 * @param {Deps} deps - Services
 * @param {Principal} p - Job requester restricted to one project
 * @param {string} query - Task description
 * @param {number} budget - Configured memory allowance
 * @returns {Promise<{ text: string, matches: Memory[] }>} The context block and
 * the notes it contains.
 */
export const retrieve = async (deps, p, query, budget) => {
  const rows = await read(
    deps,
    { ...p, proposal: 'agent' },
    { action: 'list', status: 'active' }
  );
  const items = rows.filter(item => !item.needsReview);
  const scores = await similarities(deps, items, query);
  const { text, included } = await rankContext(items, query, budget, scores);
  return { text, matches: included.map(({ item }) => item) };
};

/** Explain eligibility before sending any notes to the embedding model.
 * @param {Memory} item - Caller-visible note
 * @param {string} project - Simulated job project
 * @param {number} now - Current time
 * @returns {'Wrong scope' | 'Archived' | 'Awaiting review' | 'Expired' | null}
 * Why the note is left out, or null when eligible.
 */
const exclusion = (item, project, now) => {
  if (item.scope === 'project' && item.projectId !== project) {
    return 'Wrong scope';
  }
  if (item.status === 'archived') {
    return 'Archived';
  }
  if (item.status === 'pending' || item.needsReview) {
    return 'Awaiting review';
  }
  if (item.expiresAt !== null && item.expiresAt <= now) {
    return 'Expired';
  }
  return null;
};

/** Preview as the signed-in owner, never as an arbitrary requester.
 * @param {Deps} deps - Services
 * @param {Principal} p - Verified caller
 * @param {Input} q - Project and task
 * @returns {Promise<{ matches: (Memory & Omit<Awaited<ReturnType<typeof
 * rankContext>>['included'][number], 'item'>)[], excluded: (Awaited<ReturnType<typeof
 * rankContext>>['excluded'][number] | { id: string, title: string, reason:
 * string })[], tokens: number, budget: number }>} What a job would receive and
 * what it would not.
 */
export const previewRetrieval = async (deps, p, q) => {
  if (
    !p.admin ||
    p.proposal ||
    !q.projectId ||
    (p.projects && !p.projects.includes(q.projectId))
  ) {
    throw forbidden('Memory preview unavailable');
  }
  if (!q.body?.trim()) {
    throw invalid('Task description required');
  }
  const { memoryTokens: budget } = await deps.settings.get('swarm');
  if (!budget) {
    return { matches: [], excluded: [], tokens: 0, budget };
  }
  const rows = await read(deps, p, { action: 'list' });
  const now = deps.clock.now();
  const skipped = [];
  const items = [];
  for (const item of rows) {
    const reason = exclusion(item, q.projectId, now);
    if (reason) {
      skipped.push({ id: item.id, title: item.title, reason });
    } else {
      items.push(item);
    }
  }
  const scores = await similarities(deps, items, q.body);
  const { text, included, excluded } = await rankContext(
    items,
    q.body,
    budget,
    scores
  );
  const matches = included.map(({ item, ...detail }) => ({
    ...item,
    ...detail,
  }));
  return {
    matches,
    excluded: [...excluded, ...skipped],
    tokens: Buffer.byteLength(text),
    budget,
  };
};
