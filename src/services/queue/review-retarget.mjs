// A review whose model or node somebody chose by hand vouches for nothing on
// its own: whoever may queue could pick who reviews their own work.

/** @import { Row } from '#store/types.d.ts' */
/** @import { EnqueueInput } from './enqueue.mjs' */

/** @typedef {Partial<Pick<Row,'provider'|'model'|'effort'|'node_targets'|'node_affinity'>>} Target */

/** @type {(keyof Target)[]} */
const COLUMNS = [
  'provider',
  'model',
  'effort',
  'node_targets',
  'node_affinity',
];

/** @param {Row} row - Job before an edit
 * @param {Record<string, unknown>} metadata - Metadata to save
 * @param {Target} next - What the edit sets */
export const noteRetarget = (row, metadata, next) => {
  const changed = COLUMNS.some(
    column => column in next && (next[column] ?? null) !== (row[column] ?? null)
  );
  if (row.kind === 'review' && changed) {
    metadata.retargeted = true;
  }
};

/** What somebody who queues a job can name to steer who runs it. */
const CHOICES = /** @type {const} */ ([
  'provider',
  'model',
  'effort',
  'nodeAffinity',
  'accountId',
  'gpu',
]);

/** @param {EnqueueInput} input - As asked for, before any default
 * @returns {boolean} Whether it picks the model or the node */
export const picksTarget = input =>
  CHOICES.some(key => Boolean(input[key])) || Boolean(input.labels?.length);
