import { setImmediate } from 'node:timers/promises';

import { selection, visibleRows } from './memory-access.mjs';
import { fields, openText, revisionOf } from './memory-content.mjs';

/** @import {Row} from '#store/types.d.ts' */
/** @import {Principal,Deps} from './memory-access.mjs' */
/** @import {Memory,Input} from './memory-content.mjs' */
/** @typedef {{title:string,body:string,tags:string[]}} Text */
/** @typedef {Awaited<ReturnType<typeof selection>>[number]} Note */
/** The earlier note and the revision of its text.
 * @typedef {{id:string,title:string,revision:string}} Repeats
 */

/** How much of their words two notes share when they say the same. Notes of
 * different jobs about one fact reach about half, others a third at most.
 */
const ALIKE = 0.4;

/** Two short notes can share a few words by chance. */
const MIN_SHARED = 5;

/**
 * Scores how many words two notes share, from 0 to 1.
 *
 * @param {Set<string>} a - Words of one note
 * @param {Set<string>} b - Words of another
 * @returns {number} The similarity
 */
const likeness = (a, b) => {
  if (a.size > b.size) {
    return likeness(b, a);
  }
  if (a.size < MIN_SHARED || 2 * a.size < ALIKE * (a.size + b.size)) {
    return 0;
  }
  let shared = 0;
  for (const word of a) {
    if (b.has(word)) {
      shared++;
    }
  }
  return shared < MIN_SHARED ? 0 : (2 * shared) / (a.size + b.size);
};

/** Put the second note below the first. Shared words say nothing about what two
 * sentences mean, so only a title or body that is already there is left out.
 * @param {Text} into - Note that stays
 * @param {Text} from - Note that repeats it
 * @returns {Text} The merged note
 */
export const combine = (into, from) => {
  const known = `\n${into.title}\n${into.body}\n`;
  const added = [from.title, from.body].filter(
    part => !known.includes(`\n${part}\n`)
  );
  return {
    title: into.title,
    body: [into.body, ...added].join('\n\n'),
    tags: [...new Set([...into.tags, ...from.tags])].slice(0, 20),
  };
};

/**
 * Which of two notes was there first. An accepted one stands before any
 * suggestion, so a merge never replaces it with text nobody read.
 * @param {Row} a - Stored memory
 * @param {Row} b - Stored memory
 * @returns {number} Negative when `a` comes first
 */
const precedes = (a, b) =>
  a.status === b.status
    ? Number(a.created_at) - Number(b.created_at) || (a.id < b.id ? -1 : 1)
    : Number(b.status === 'active') - Number(a.status === 'active');

/**
 * Whether one note may take in another: both current and in the same place.
 * A suggestion only one person may read cannot go into one that others review.
 * @param {Row} into - Stored memory
 * @param {Row} from - Stored memory
 * @returns {boolean} Whether they can merge
 */
export const mergeable = (into, from) =>
  into.id !== from.id &&
  ![into.status, from.status].includes('archived') &&
  into.scope === from.scope &&
  into.person_id === from.person_id &&
  into.project_id === from.project_id &&
  (into.status === 'active' || into.reviewer_id === from.reviewer_id);

/** The earlier note one repeats most.
 * @param {Note} note - A note
 * @param {Note[]} notes - Every current note
 * @returns {Note|undefined} The note to merge it into
 */
const repeated = (note, notes) => {
  let best;
  let score = 0;
  for (const other of notes) {
    if (precedes(other.row, note.row) >= 0 || !mergeable(other.row, note.row)) {
      continue;
    }
    const value = likeness(other.entry.words, note.entry.words);
    if (
      value >= ALIKE &&
      (value > score ||
        (value === score && best && precedes(other.row, best.row) < 0))
    ) {
      best = other;
      score = value;
    }
  }
  return best;
};

/** An unfiltered page already has the candidates for its status. An active
 * note can only repeat another active note. Pending ones can repeat both.
 * @param {Deps} deps - Services
 * @param {Principal} p - Caller
 * @param {Input} q - Page filters
 * @param {Note[]} rows - Matching notes before pagination
 * @returns {Promise<Note[]>} Visible candidates
 */
const candidatesFor = async (deps, p, q, rows) => {
  const { scope, projectId, status } = q;
  if (q.search || q.tags?.length || q.id) {
    return selection(
      deps,
      p,
      {
        action: 'list',
        scope,
        projectId,
        status: status === 'active' ? 'active' : undefined,
      },
      true
    );
  }
  if (status !== 'pending') {
    return rows;
  }
  const active = await selection(
    deps,
    p,
    { action: 'list', scope, projectId, status: 'active' },
    true
  );
  return [...rows, ...active];
};

/** Tell which notes of a page nearly repeat an earlier one in the same place.
 * @param {Deps} deps - Services
 * @param {Principal} p - Person who may merge them
 * @param {{items:Memory[],q:Input,rows:Note[]}} page - Visible page and its selection
 * @returns {Promise<(Memory & {repeats?:Repeats})[]>} The page, with what to merge
 */
export const withRepeats = async (deps, p, { items, q, rows }) => {
  if (!items.some(item => item.status !== 'archived')) {
    return items;
  }
  const now = deps.clock.now();
  const candidates = await candidatesFor(deps, p, q, rows);
  const notes = candidates.filter(
    ({ row }) =>
      row.status !== 'archived' &&
      (row.expires_at === null || Number(row.expires_at) > now)
  );
  const byId = new Map(notes.map(note => [note.row.id, note]));
  const matches = new Map();
  for (const item of items) {
    const note = byId.get(item.id);
    const into = note && repeated(note, notes);
    if (into) {
      matches.set(item.id, into.row.id);
    }
    if (notes.length > 500) {
      await setImmediate();
    }
  }
  const targets = await visibleRows(
    deps,
    p,
    { action: 'list' },
    { ids: [...new Set(matches.values())] }
  );
  const texts = new Map(
    targets.map(row => [row.id, openText(deps, row, row.id).value])
  );
  return items.map(item => {
    const id = matches.get(item.id);
    const text = texts.get(id);
    return text && fields.safeParse(combine(text, item)).success
      ? {
          ...item,
          repeats: { id, title: text.title, revision: revisionOf(text) },
        }
      : item;
  });
};
