import { visibleRows } from './memory-access.mjs';
import { fields, openText, revisionOf } from './memory-content.mjs';

/** @import {Row} from '#store/types.d.ts' */
/** @import {Principal,Deps} from './memory-access.mjs' */
/** @import {Memory} from './memory-content.mjs' */
/** @typedef {{title:string,body:string,tags:string[]}} Text */
/** @typedef {{row:Row,text:Text,words:Set<string>}} Note */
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
 * Splits a note into the distinct words worth comparing.
 *
 * @param {string} text - Title and body
 * @returns {Set<string>} The distinct words
 */
const wordsOf = text =>
  new Set(
    text
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu)
      ?.filter(word => word.length > 2)
  );

/**
 * Scores how many words two notes share, from 0 to 1.
 *
 * @param {Set<string>} a - Words of one note
 * @param {Set<string>} b - Words of another
 * @returns {number} The similarity
 */
const likeness = (a, b) => {
  const shared = a.intersection(b).size;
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
 * Keys a note by scope, project and person.
 *
 * @param {Row} row - Stored memory
 * @returns {string} The key of the place
 */
const placeOf = row =>
  JSON.stringify([row.scope, row.project_id, row.person_id]);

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

/** Open the notes that can repeat each other. An unreadable one matches nothing.
 * @param {Deps} deps - Services
 * @param {Principal} p - Caller
 * @returns {Promise<Note[]>} Current notes this caller reads
 */
const openNotes = async (deps, p) => {
  const now = deps.clock.now();
  const rows = await visibleRows(deps, p, { action: 'list' });
  return rows.flatMap(row => {
    if (
      row.status === 'archived' ||
      (row.expires_at !== null && Number(row.expires_at) <= now)
    ) {
      return [];
    }
    try {
      const text = openText(deps, row, row.id).value;
      return [{ row, text, words: wordsOf(`${text.title} ${text.body}`) }];
    } catch {
      return [];
    }
  });
};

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
  placeOf(into) === placeOf(from) &&
  (into.status === 'active' || into.reviewer_id === from.reviewer_id);

/** The earlier note one repeats most.
 * @param {Note} note - A note
 * @param {Note[]} notes - Every current note
 * @returns {Note|undefined} The note to merge it into
 */
const repeated = (note, notes) =>
  notes
    .filter(
      other =>
        mergeable(other.row, note.row) &&
        precedes(other.row, note.row) < 0 &&
        likeness(other.words, note.words) >= ALIKE
    )
    .toSorted(
      (a, b) =>
        likeness(b.words, note.words) - likeness(a.words, note.words) ||
        precedes(a.row, b.row)
    )[0];

/** Tell which notes of a page nearly repeat an earlier one in the same place.
 * @param {Deps} deps - Services
 * @param {Principal} p - Person who may merge them
 * @param {Memory[]} items - Visible page
 * @returns {Promise<(Memory & {repeats?:Repeats})[]>} The page, with what to merge
 */
export const withRepeats = async (deps, p, items) => {
  if (!items.some(item => item.status !== 'archived')) {
    return items;
  }
  const notes = await openNotes(deps, p);
  const byId = new Map(notes.map(note => [note.row.id, note]));
  return items.map(item => {
    const note = byId.get(item.id);
    const into = note && repeated(note, notes);
    if (!into) {
      return item;
    }
    const { id } = into.row;
    const { title } = into.text;
    const revision = revisionOf(into.text);
    // Two long notes can be too much for one.
    return fields.safeParse(combine(into.text, note.text)).success
      ? { ...item, repeats: { id, title, revision } }
      : item;
  });
};
