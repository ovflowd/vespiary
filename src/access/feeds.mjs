import { categoryOf } from '#services/log-levels.mjs';

import { WORK_READS } from './tags.mjs';

/**
 * What of the feeds and notices a narrowed token reads. Activity opens them,
 * and each entry still needs the read it is about.
 */

/** The reads the events of a log category take; any other takes all. */
const CATEGORY_READS = Object.freeze({
  jobs: ['jobs:read'],
  requests: ['requests:read'],
  approvals: ['approvals:read'],
  orchestrator: ['machines:read'],
  cluster: ['machines:read'],
  runners: ['machines:read'],
  sources: ['projects:read'],
  messaging: ['settings:read'],
  admin: ['audit:read'],
});

/** The reads a kind of notice takes; any other takes all. */
const NOTICE_READS = Object.freeze({
  job: ['jobs:read'],
  request: ['requests:read'],
  approval: ['approvals:read'],
  ci: ['projects:read'],
  node: ['machines:read'],
  usage: ['machines:read'],
  doctor: ['machines:read'],
  store: ['machines:read'],
  account: ['settings:read'],
  update: ['settings:read'],
  terms: ['settings:read'],
});

/**
 * @param {string} type - An event type
 * @returns {readonly string[]} The reads it takes
 */
export const readsOfEvent = type => {
  // The queue's events name jobs; the board is free text.
  if (type.startsWith('queue.')) {
    return ['jobs:read', 'queue:read'];
  }

  const category = categoryOf(type);

  return !type.startsWith('board.') && Object.hasOwn(CATEGORY_READS, category)
    ? CATEGORY_READS[/** @type {keyof typeof CATEGORY_READS} */ (category)]
    : WORK_READS;
};

/**
 * @param {{ boxes?: readonly string[] }} auth - The caller
 * @param {...string} wanted - Some reads
 * @returns {boolean} Whether they may have what takes those: anybody but a
 * narrowed token may
 */
export const reads = ({ boxes }, ...wanted) =>
  !boxes || wanted.every(box => boxes.includes(box));

/**
 * @param {{ boxes?: readonly string[] }} auth - The caller
 * @param {string} type - An event type
 * @returns {boolean} Whether they may hear of it
 */
export const hearsEvent = (auth, type) => reads(auth, ...readsOfEvent(type));

/**
 * @param {{ boxes?: readonly string[] }} auth - The caller
 * @returns {(notice: { kind: string, activity?: string }) => boolean} Whether
 * they may read a notice
 */
export const noticesFor =
  auth =>
  ({ kind, activity }) => {
    // A finished job is filed under activity, which also holds free text.
    const about = activity === 'finished' ? 'job' : kind;

    return reads(
      auth,
      ...(Object.hasOwn(NOTICE_READS, about)
        ? NOTICE_READS[/** @type {keyof typeof NOTICE_READS} */ (about)]
        : WORK_READS)
    );
  };
