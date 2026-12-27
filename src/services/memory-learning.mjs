import { setImmediate } from 'node:timers/promises';

import { conflict, forbidden } from '#core/errors.mjs';
import { fromJson } from '#store/columns.mjs';

import { copyKey, noteKey } from './memory-content.mjs';

/** @import {Job,ServiceDeps} from './types.d.ts' */
/** @import {Deps,Principal} from './memory-access.mjs' */
/** @import {Memory} from './memory-content.mjs' */

/** Suggestions one job may leave waiting, so a loop cannot flood the review. */
const MAX_PER_JOB = 10;

/** Suggestions of all jobs that may wait in one place. */
const MAX_WAITING = 100;

/** Decide where a job may suggest, given the personal notes it read. An owner
 * can review text that may repeat their own notes, and nobody else sees it
 * before. Anyone else cannot accept project notes, so theirs stay in Mine.
 * @param {ServiceDeps} deps - Store
 * @param {string} jobId - Job that suggests
 * @param {string|null|undefined} person - Its requester
 * @returns {Promise<{scope:'project'|'person'|null,reviewer:string|null}>} Widest scope and the only person who may review
 */
const exposure = async ({ store }, jobId, person) => {
  const read = await store.all(
    'SELECT person_id FROM job_personal_context WHERE job_id=?',
    [jobId]
  );
  if (!read.length) {
    return { scope: 'project', reviewer: null };
  }
  if (!person || read.some(row => row.person_id !== person)) {
    return { scope: null, reviewer: null };
  }
  const row = await store.get('SELECT roles FROM people WHERE id=?', [person]);
  return fromJson(row?.roles, []).includes('owner')
    ? { scope: 'project', reviewer: person }
    : { scope: 'person', reviewer: null };
};

/** Tell a job's prompt which scope a suggestion may use, after its context is
 * built. There is none while memory is off or when it could not be accepted.
 * @param {Deps} deps - Services
 * @param {Job} job - Leased job
 * @returns {Promise<'project' | 'person' | null>} The allowed scope, or null
 * when the job may not suggest.
 */
export const suggestionScope = async (deps, job) => {
  const { memoryTokens } = await deps.settings.get('swarm');
  if (!memoryTokens) {
    return null;
  }
  const { scope } = await exposure(deps, job.id, job.requesterPersonId);
  return scope;
};

/** Refuse a suggestion that repeats a note or lands on a full review.
 * @param {ServiceDeps} deps - Store and key
 * @param {string} jobId - Job that suggests
 * @param {{title:string,body:string}} note - Suggested text
 * @param {{kind:Memory['scope'],project:string|null|undefined,person:string|null|undefined}} place - Destination
 */
const checkNew = async (deps, jobId, note, { kind, project, person }) => {
  const own = await deps.store.get(
    "SELECT count(*) AS n FROM memories WHERE source_job_id=? AND status='pending'",
    [jobId]
  );
  if (Number(own?.n) >= MAX_PER_JOB) {
    throw conflict(
      `This job already has ${MAX_PER_JOB} suggestions waiting for review`
    );
  }
  const rows = await deps.store.all(
    "SELECT * FROM memories WHERE scope=? AND COALESCE(project_id,'')=? AND COALESCE(person_id,'')=? AND COALESCE(reviewer_id,?)=? AND status IN ('active','pending')",
    [
      kind,
      project ?? '',
      kind === 'person' ? (person ?? '') : '',
      person ?? '',
      person ?? '',
    ]
  );
  const text = noteKey(note);
  for (const [i, row] of rows.entries()) {
    if (i % 128 === 127) {
      await setImmediate();
    }
    if (copyKey(deps, row).text === text) {
      throw conflict('This memory exists or already waits for review');
    }
  }
  const waiting = rows.filter(
    row => row.status === 'pending' && row.source_job_id
  );
  if (waiting.length >= MAX_WAITING) {
    throw conflict(
      `${MAX_WAITING} suggestions already wait for review here. Try again later.`
    );
  }
};

/** Check what a job may suggest before its text is saved.
 * @param {Deps} deps - Services
 * @param {Principal & {job:string}} p - Verified worker
 * @param {{title:string,body:string}} note - Suggested text
 * @param {{kind:Memory['scope'],project:string|null|undefined,isNew:boolean}} place - Destination
 * @returns {Promise<string|null>} The only person who may see it before it is accepted
 */
export const checkSuggestion = async (
  deps,
  { job, person },
  note,
  { kind, project, isNew }
) => {
  const { scope, reviewer } = await exposure(deps, job, person);
  if (!scope) {
    throw forbidden(
      "This job read another person's notes, so it cannot suggest memories"
    );
  }
  if (scope === 'person' && kind !== 'person') {
    throw forbidden(
      'This job read personal notes. It can only suggest memories with scope person.'
    );
  }
  if (isNew) {
    const { memoryTokens } = await deps.settings.get('swarm');
    if (!memoryTokens) {
      throw forbidden('Memory is turned off, so jobs cannot suggest memories');
    }
    await checkNew(deps, job, note, { kind, project, person });
  }
  return kind === 'person' ? null : reviewer;
};
