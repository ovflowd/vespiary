/**
 * The model a provider's CLI picks when nobody chose one. Vespiary passes none
 * then, so all it can tell is what earlier runs like that reported.
 */

import { mainModel } from '#providers/usage.mjs';
import { fromJson } from '#store/columns.mjs';

import { getValue, setValue } from './kv.mjs';

/** @import { ServiceDeps } from './types.d.ts' */

/**
 * @typedef {object} DefaultRun
 * @property {string | null} accountId - Its account, null for the CLI's own
 * login
 * @property {string} model - The model it reported
 * @property {number} at - When
 */

/** Holds the last such run of an orchestrator, by provider and account. */
const NAMESPACE = 'default-models';

/** Jobs looked through, so an account that ran a while ago is still found. */
const JOBS_READ = 100;

/**
 * Remembers what an orchestrator reported when nobody chose its model; its
 * usage rows do not tell. Jobs do, so they need no record.
 *
 * @param {ServiceDeps} deps - The store and the clock
 * @param {{ provider: string, accountId: string | null, model: string | null }} source - Where it
 * ran, and the model chosen for it
 * @param {{ model: string | null, outputTokens: number }[]} entries - Its usage
 * @returns {Promise<void>}
 */
export const noteDefaultRun = async (
  deps,
  { provider, accountId, model },
  entries
) => {
  const reported = mainModel(entries);
  if (model || !reported) {
    return;
  }

  const runs = await getValue(deps, NAMESPACE, provider);
  const run = { accountId, model: reported, at: deps.clock.now() };
  await setValue(deps, {
    namespace: NAMESPACE,
    key: provider,
    value: { ...runs, [accountId ?? '']: run },
  });
};

/**
 * The newest run without a chosen model of each account of a provider.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} provider - The provider
 * @returns {Promise<DefaultRun[]>} The runs, newest first
 */
export const defaultRuns = async (deps, provider) => {
  const rows = await deps.store.all(
    `SELECT metadata, finished_at FROM jobs
     WHERE state = 'succeeded' AND provider = ? AND model IS NULL
     ORDER BY finished_at DESC LIMIT ${JOBS_READ}`,
    [provider]
  );
  const jobs = rows.map(row => {
    const { model, accountId } = fromJson(row.metadata, {});

    return { accountId: accountId ?? null, model, at: Number(row.finished_at) };
  });
  const noted = await getValue(deps, NAMESPACE, provider);
  const newest = [...jobs, ...Object.values(noted ?? {})]
    .filter(run => run.model)
    .toSorted((a, b) => b.at - a.at);
  const accounts = new Map();
  for (const run of newest) {
    if (!accounts.has(run.accountId)) {
      accounts.set(run.accountId, run);
    }
  }

  return [...accounts.values()];
};
