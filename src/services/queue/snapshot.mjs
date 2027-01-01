/**
 * What one read of the queue's holds asks the store for once, however many
 * jobs and nodes need it.
 */

import { LEASE_OFFERS } from '../constants.mjs';
import { getValues } from '../kv.mjs';
import { list as listNodes } from '../nodes.mjs';
import { hookReader, offerReader } from './node-holds.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { NodeInfo, QueueDeps } from '../types.d.ts' */

/** The first jobs of the series of all queued reviews, and the work between. */
const SERIES = `SELECT * FROM jobs WHERE id IN (
  SELECT COALESCE(review_root, parent_id) FROM jobs
    WHERE state = 'queued' AND (review_root IS NOT NULL OR kind = 'review')
  UNION SELECT work.review_root FROM jobs review
    JOIN jobs work ON work.id = review.parent_id
    WHERE review.state = 'queued' AND review.kind = 'review' AND review.review_root IS NULL)`;

/**
 * @template {unknown[]} A
 * @template R
 * @param {(...args: A) => Promise<R>} read - A read of the store
 * @returns {(...args: A) => Promise<R>} It, run once for each set of arguments
 */
const once = read => {
  /** @type {Map<string, R>} */
  const found = new Map();
  return async (...args) => {
    const key = JSON.stringify(args);
    if (!found.has(key)) {
      const value = await read(...args);
      found.set(key, value);
    }
    return /** @type {R} */ (found.get(key));
  };
};

/**
 * One read-only answer asks for the accounts and projects again for every job
 * and every node that refuses it, so read each of them only once.
 *
 * @param {QueueDeps} deps - Queue services
 * @returns {QueueDeps} The services for that answer
 */
export const sharedReads = deps => ({
  ...deps,
  accounts: { ...deps.accounts, list: once(deps.accounts.list) },
  settings: { ...deps.settings, get: once(deps.settings.get) },
  projects: {
    ...deps.projects,
    get: once(deps.projects.get),
    list: once(deps.projects.list),
  },
});

/**
 * For an answer about many jobs: the offers of all nodes and the series of all
 * queued reviews are read together, and the nodes once.
 *
 * @param {QueueDeps} deps - Queue services
 * @param {NodeInfo[]} nodes - Node heartbeats
 * @param {Row[]} rows - The queued jobs that are asked about
 * @returns {Promise<QueueDeps & {shared: NonNullable<QueueDeps['shared']>}>}
 * The services for that answer
 */
export const snapshotOf = async (deps, nodes, rows) => {
  const ids = nodes.map(node => node.id);
  const offers = await getValues(deps, LEASE_OFFERS, ids);
  const reviews = rows.some(row => row.review_root || row.kind === 'review');
  /** @type {Row[]} */
  let series = [];
  if (reviews) {
    series = await deps.store.all(SERIES);
  }
  const jobs = new Map(series.map(row => [String(row.id), row]));
  const answer = sharedReads(deps);
  return {
    ...answer,
    shared: {
      /** @param {string} id - Job
       * @returns {Promise<Row|undefined>} It */
      jobRow: async id =>
        jobs.get(id) ?? deps.store.get('SELECT * FROM jobs WHERE id=?', [id]),
      offerOf: offerReader(deps, new Map(ids.map(id => [id, offers.get(id)]))),
      hookedOn: hookReader(answer),
      nodes: once(() => listNodes(deps)),
    },
  };
};
