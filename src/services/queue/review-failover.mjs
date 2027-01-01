/**
 * What moving a queued review that Vespiary picked has to keep: whom it stays
 * independent of, and the review provider a person set.
 */

import { fromJson } from '#store/columns.mjs';

import { childRoot, declinedProviders } from '../review/children.mjs';
import { PROVIDER_DOWN } from './availability.mjs';
import { setReviewer } from './refusal-targets.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Project, QueueDeps } from '../types.d.ts' */

/** @typedef {(project: Project, row: Row, provider: string) => Promise<'soon'|'later'|undefined>} Runs When a node could run a queued job on a provider, as `runsSomewhere` tells */

/** @typedef {{independent:{provider:string,model:string|null}[],held?:boolean,away?:boolean,set?:string}} ReviewMove `away`: too
 * late to wait for a node, which still keeps the job from being given up */

/** Who queues the reviews whose provider nobody named. */
const PICKED = new Set(['review-autopilot', 'review-triage']);

/** A triage and a tie-break need another reviewer than the round they rule on,
 * and nobody asks a provider again that declined this commit.
 * @param {QueueDeps} deps - Store
 * @param {Row} row - Queued review
 * @returns {Promise<ReviewMove['independent']>} Targets it must not move to */
async function independentOf(deps, row) {
  const root = await childRoot(deps, row);
  const series = fromJson(root?.review_data, {});
  const history = series.history ?? [];
  const prior = history.findLast(
    (/** @type {Row} */ round) => round.reviewedSha
  );
  const disputed = prior?.responses?.some(
    (/** @type {Row} */ item) => item.status === 'disputed'
  );
  const ruled = row.created_by === 'review-triage' || disputed;
  const declined = [...declinedProviders({ ...series, history })];
  return [
    ...(ruled && prior?.provider
      ? [{ provider: prior.provider, model: prior.model ?? null }]
      : []),
    ...declined.map(provider => ({ provider: String(provider), model: null })),
  ];
}

/**
 * @param {QueueDeps} deps - Services
 * @param {Row} row - Queued job
 * @param {{runs:Runs|undefined,reason:string,excluded:boolean}} at - How to ask
 * the nodes, why the job cannot run here, and whether it retries a refusal
 * @returns {Promise<ReviewMove|undefined>} Undefined for any other job
 */
export async function reviewMove(deps, row, { runs, reason, excluded }) {
  if (row.kind !== 'review' || !PICKED.has(row.created_by)) {
    return;
  }
  const independent = await independentOf(deps, row);
  // At a usage limit the listed fallbacks apply, as they do for any job.
  if (!runs || !(excluded || PROVIDER_DOWN.test(reason))) {
    return { independent };
  }
  const project = await deps.projects.get(row.project_id);
  const swarm = await deps.settings.get('swarm');
  const set = setReviewer(swarm, project)?.provider;
  const current = await runs(project, row, row.provider);
  const move = {
    independent,
    held: current !== 'soon',
    away: current === 'later',
  };
  if (!set) {
    return move;
  }
  const elsewhere = await runs(project, row, set);
  if (elsewhere === 'soon') {
    return { ...move, set };
  }
  return elsewhere ? { ...move, away: true } : move;
}

/** While a node runs the set review provider, or is still waited for, only that
 * one may take a picked review.
 * @param {Row} row - Queued job
 * @param {string|undefined} set - That provider, if so
 * @param {{retryModel:boolean,takes:{provider:string,problem?:string}[]}} route - Whether
 * the job has to leave its model, and the targets that may replace it
 * @returns {string|undefined} The only provider the job may have */
export function onlyOn(row, set, { retryModel, takes }) {
  const own = row.provider === set && !retryModel;
  const other = takes.some(
    target => target.provider === set && !target.problem
  );
  return own || other ? set : undefined;
}

/** A provider a person named stays theirs to change while it cannot run.
 * @param {Row} metadata - Scheduling history
 * @param {string} reason - Why the job cannot run on it
 * @returns {boolean} Whether the job waits for it */
export const personsChoice = (metadata, reason) =>
  metadata.providerChosen === true && PROVIDER_DOWN.test(reason);
