import { carried, classify } from './convergence.mjs';

/** @import {Finding} from './contract.mjs' */
/** @import {FindingDecision} from './convergence.mjs' */
/** @import {Round} from '#services/review/prompts.mjs' */

const serious = new Set([
  'access-control',
  'data-loss',
  'draft-loss',
  'upgrade-break',
  'failing-check',
]);

/** Compare observations only at the revisions selected by the series.
 * @param {Finding} item - Current report
 * @param {string} head - Reviewed commit
 * @param {string} previous - Previous reviewed commit
 * @param {string|undefined} base - Original target
 * @returns {string|undefined} Outcome of the comparison, if attempted */
function compare({ comparison }, head, previous, base) {
  if (!comparison) {
    return;
  }
  const { head: now, base: target } = comparison;
  if (now.sha !== head || now.exit === null) {
    return 'inconclusive';
  }
  if (now.exit === 0) {
    return 'not-reproduced';
  }
  if (!target || target.sha !== base || target.exit === null) {
    return 'inconclusive';
  }
  if (target.exit === 1) {
    return now.output === target.output ? 'predates-change' : 'inconclusive';
  }
  return comparePrevious(comparison, previous);
}

/** @param {NonNullable<Finding['comparison']>} comparison - Head fails, base passes
 * @param {string} previous - Earlier pin
 * @returns {string} Whether the last fix introduced this failure */
function comparePrevious({ head: now, previous: before }, previous) {
  if (!before || before.sha !== previous || before.exit === null) {
    return 'inconclusive';
  }
  if (before.exit === 0) {
    return now.sha === previous ? 'inconclusive' : 'fix-regression';
  }
  return now.output === before.output ? 'branch-defect' : 'inconclusive';
}

/** Reconcile a report against completed structured reviews only. A passing
 * reproduction contradicting a still-open blocker needs a second opinion.
 * @param {Finding} item - Validated finding
 * @param {Round[]} history - Completed structured reviews
 * @param {{head:string,base?:string,followupId?:string}} pins - Trusted revisions and link
 * @returns {FindingDecision} Effective decision and supporting links */
export function reconcile(item, history, { head, base, followupId }) {
  const previous = history.at(-1);
  if (!previous) {
    return classify(item, true, []);
  }
  const prior = previous.findings?.filter(entry => entry.blocks) ?? [];
  const known = history.findLast(round =>
    round.findings?.some(entry => entry.id === item.id)
  );
  const result = compare(item, head, previous.head, base);
  const links = {
    ...(known && { linkedReview: known.reviewId }),
    ...(followupId && { followupId }),
  };
  if (carried(item, prior)) {
    const index = prior.findIndex(entry => entry.id === item.id);
    const fixed = previous.responses?.[index]?.status === 'fixed';
    return {
      ...item,
      linkedReview: previous.reviewId,
      ...carriedDecision(result, fixed),
    };
  }
  const decision =
    linkDecision(item, result, known, followupId) ??
    newFinding(item, result, history.length >= 2);
  return { ...item, ...links, ...decision };
}

/** A proven regression supersedes a stale link.
 * @param {Finding} item - Current finding
 * @param {string|undefined} result - Current observations
 * @param {Round|undefined} known - Previous occurrence
 * @param {string|undefined} followupId - Open record
 * @returns {{blocks:boolean,rule:string}|undefined} Decision if already settled */
function linkDecision(item, result, known, followupId) {
  if (result === 'fix-regression') {
    return { blocks: true, rule: result };
  }
  if (
    !result &&
    known?.findings?.some(
      entry => entry.id === item.id && entry.rule === 'already-fixed'
    )
  ) {
    return { blocks: false, rule: 'already-fixed' };
  }
  if (followupId) {
    return { blocks: false, rule: 'tracked-follow-up' };
  }
  if (result === 'not-reproduced' || result === 'predates-change') {
    const rule =
      result === 'not-reproduced' && known ? 'already-fixed' : result;
    return { blocks: false, rule };
  }
}

/** @param {string|undefined} result - Comparison outcome
 * @param {boolean} fixed - Author reported the same fingerprint fixed
 * @returns {{blocks:boolean,rule:string}} Decision for a former blocker */
function carriedDecision(result, fixed) {
  if (result === 'not-reproduced') {
    return { blocks: !fixed, rule: fixed ? 'already-fixed' : 'inconclusive' };
  }
  return { blocks: true, rule: 'previous-unfixed' };
}

/** @param {Finding} item - Newly reported defect
 * @param {string|undefined} result - Comparison outcome
 * @param {boolean} late - At least two completed structured reviews
 * @returns {{blocks:boolean,rule:string}} Release bar for a new defect */
function newFinding(item, result, late) {
  const uncertain = { blocks: true, rule: 'inconclusive' };
  if (result === 'inconclusive') {
    return uncertain;
  }
  const ordinary = item.reachable === 'ordinary single-user flow';
  const high = ordinary && ['critical', 'high'].includes(item.severity);
  if (serious.has(item.class) || (ordinary && item.class === 'crash-wedge')) {
    return { blocks: true, rule: 'serious-defect' };
  }
  if (!result && item.origin === 'introduced-by-fix') {
    return uncertain;
  }
  if (result && high) {
    return { blocks: true, rule: 'reproduced-high-impact' };
  }
  if (late) {
    if (!result && (high || (item.blocking && item.reproduction))) {
      return uncertain;
    }
    return { blocks: false, rule: 'late-finding' };
  }
  return secondRound(item);
}

/** @param {Finding} item - Newly reported after the first fix
 * @returns {{blocks:boolean,rule:string}} Existing second-round threshold */
function secondRound(item) {
  const second = classify(
    item.comparison
      ? {
          ...item,
          origin: 'pre-existing-in-branch',
          reproduction: item.comparison.command,
        }
      : item,
    false,
    []
  );
  return { blocks: second.blocks, rule: second.rule };
}
