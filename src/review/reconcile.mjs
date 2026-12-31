import {
  blockerCandidates,
  classify,
  releaseExclusion,
} from './convergence.mjs';

/** @import {Finding} from './contract.mjs' */
/** @import {FindingDecision} from './convergence.mjs' */
/** @import {Round} from '#services/review/prompts.mjs' */

const uncertain = { blocks: true, rule: 'inconclusive' };

/** @param {Round[]} history - Review attempts in order
 * @param {unknown} head - Current revision
 * @returns {string|undefined} Most recent distinct structured review pin */
export const previousComparisonHead = (history, head) =>
  history.findLast(
    round => round.findings && round.reviewedSha && round.head !== head
  )?.head;

/** Compare observations only at the revisions selected by the series.
 * @param {Finding['comparison']} comparison - Current observations
 * @param {string} head - Reviewed commit
 * @param {string|undefined} previous - Previous distinct reviewed commit
 * @param {string|undefined} base - Original target
 * @returns {string|undefined} Outcome of the comparison, if attempted */
function compare(comparison, head, previous, base) {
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
  if (
    !target ||
    target.sha === now.sha ||
    target.sha !== base ||
    target.exit === null
  ) {
    return 'inconclusive';
  }
  if (target.exit === 1) {
    return now.output === target.output ? 'predates-change' : 'inconclusive';
  }
  return comparePrevious(comparison, previous);
}

/** @param {NonNullable<Finding['comparison']>} comparison - Head fails, base passes
 * @param {string|undefined} previous - Earlier pin
 * @returns {string} Whether the last fix introduced this failure */
function comparePrevious({ head: now, previous: before }, previous) {
  if (
    !before ||
    before.sha === now.sha ||
    before.sha !== previous ||
    before.exit === null
  ) {
    return 'inconclusive';
  }
  if (before.exit === 0) {
    return 'fix-regression';
  }
  return now.output === before.output ? 'branch-defect' : 'inconclusive';
}

/** Trace earlier blockers through each candidate's own review history.
 * @param {FindingDecision} item - Finding with its link to an earlier review
 * @param {Round[]} history - Structured reviews preceding the finding
 * @param {boolean} includeAmbiguous - Include candidates when collecting release classes
 * @param {string} [head] - Reviewed head, cleared after crossing to a different head
 * @returns {IterableIterator<{round:Round,item:FindingDecision,sameHead:boolean}>} Earlier blockers */
function* linkedBlockers(item, history, includeAmbiguous, head) {
  const index = history.findLastIndex(
    round => round.reviewId === item.linkedReview
  );
  if (index === -1) {
    return;
  }
  const round = history[index];
  const blockers = (round.findings ?? []).filter(entry => entry.blocks);
  let candidates = blockerCandidates(item, blockers);
  if (candidates.length > 1) {
    // Older rounds could record an arbitrary link when several candidates existed.
    if (!includeAmbiguous) {
      return;
    }
  } else if (item.linkedFinding) {
    candidates = blockers.filter(entry => entry.id === item.linkedFinding);
  }
  const sameHead = round.head === head;
  for (const candidate of candidates) {
    yield { round, item: candidate, sameHead };
    yield* linkedBlockers(
      candidate,
      history.slice(0, index),
      includeAmbiguous,
      sameHead ? head : undefined
    );
  }
}

/** Collect carried classes and keep the round-two bar on retries of that pin.
 * @param {FindingDecision} item - Finding being assessed
 * @param {Round} round - Review being assessed
 * @param {Round[]} history - Series history including this review
 * @returns {{classes:Set<Finding['class']>,second:boolean}} Classes and whether review two's threshold applies */
export function triageReleaseContext(item, round, history) {
  const structured = history.filter(
    entry => entry.reviewedSha && entry.findings
  );
  const index = structured.findIndex(
    entry => entry.reviewId === round.reviewId
  );
  const classes = new Set([item.class]);
  let second = index === 1;
  const earlier = structured.slice(0, Math.max(0, index));
  // Older inconclusive reviews could omit the link to the previous blocker.
  const linked = item.linkedReview
    ? item
    : { ...item, linkedReview: earlier.at(-1)?.reviewId };
  for (const prior of linkedBlockers(linked, earlier, true, round.head)) {
    classes.add(prior.item.class);
    second ||= prior.sameHead && prior.round === structured[1];
  }
  return { classes, second };
}

/** Compare completed results only at trusted revisions.
 * @param {Finding['comparison']} fresh - Current attempt
 * @param {Finding['comparison']} prior - Retained attempt
 * @param {{head:string,previous?:string,base?:string}} pins - Trusted revisions
 * @returns {boolean} Whether the attempts disagree at any pinned revision */
function comparisonsConflict(fresh, prior, pins) {
  return /** @type {const} */ (['head', 'base', 'previous']).some(role => {
    const current = fresh?.[role];
    const earlier = prior?.[role];
    return Boolean(
      current &&
      earlier &&
      current.sha === pins[role] &&
      earlier.sha === current.sha &&
      current.exit !== null &&
      earlier.exit !== null &&
      (current.exit !== earlier.exit ||
        (current.exit === 1 &&
          fresh?.command === prior?.command &&
          current.output !== earlier.output))
    );
  });
}

/** @param {FindingDecision} item - Current and retained evidence
 * @returns {Finding['comparison'][]} Reported observations */
const comparisons = item => [
  item.comparison,
  item.priorComparison,
  item.priorPassingComparison,
];

/** Retain unresolved observations through successive retries of a pin.
 * @param {FindingDecision} item - Current or pending finding
 * @param {Round[]} history - Structured reviews
 * @param {string} head - Trusted reviewed commit
 * @returns {Finding['comparison'][]} Observations at the same head */
function sameHeadAttempts(item, history, head) {
  const attempts = comparisons(item);
  for (const linked of linkedBlockers(item, history, false)) {
    if (linked.round.head !== head || linked.item.rule !== 'inconclusive') {
      break;
    }
    attempts.push(...comparisons(linked.item));
  }
  return attempts.filter(attempt => attempt?.head.sha === head);
}

/** Compare a new attempt with unresolved evidence at the same pin.
 * @param {Finding} item - Current finding
 * @param {FindingDecision|undefined} prior - Matched blocker at the same head
 * @param {Round[]} history - Completed structured reviews
 * @param {{head:string,base?:string}} pins - Trusted revisions
 * @returns {{result:string|undefined,conflict:Finding['comparison']}} Comparison result and contradictory evidence */
function compareRetry(item, prior, history, { head, base }) {
  const previous = previousComparisonHead(history, head);
  const pending = prior?.rule === 'inconclusive';
  const conflict =
    pending && item.comparison?.head.sha === head
      ? sameHeadAttempts(prior, history.slice(0, -1), head).find(attempt =>
          comparisonsConflict(item.comparison, attempt, {
            head,
            previous,
            base,
          })
        )
      : undefined;
  const result = conflict
    ? 'inconclusive'
    : (compare(item.comparison, head, previous, base) ??
      (pending ? 'inconclusive' : undefined));
  return { result, conflict };
}

/** Reconcile a report against completed structured reviews only. A passing
 * reproduction contradicting a still-open blocker needs a second opinion.
 * @param {Finding} item - Validated finding
 * @param {Round[]} history - Completed structured reviews
 * @param {{head:string,base?:string,followupId?:string}} pins - Trusted revisions and link
 * @returns {FindingDecision} Effective decision and supporting links */
export function reconcile(item, history, { head, base, followupId }) {
  const previous = history.at(-1);
  const registry = followupId ? { followupId } : {};
  if (!previous) {
    return { ...classify(item, true, []), ...registry };
  }
  const prior = (previous.findings ?? []).filter(entry => entry.blocks);
  const known = history.findLast(round =>
    round.findings?.some(entry => entry.id === item.id)
  );
  const index = prior.findIndex(entry => entry.id === item.id);
  const candidates = blockerCandidates(item, prior);
  const ambiguous = candidates.length > 1;
  const blocker = ambiguous ? undefined : candidates[0];
  const sameHead = previous.head === head ? blocker : undefined;
  const { result, conflict } = compareRetry(item, sameHead, history, {
    head,
    base,
  });
  const links = {
    ...linkedEvidence(
      sameHead,
      candidates.length ? previous : known,
      registry,
      head
    ),
    ...(blocker && { linkedFinding: blocker.id }),
  };
  if (conflict && conflict.head.exit === 1) {
    links.priorComparison = conflict;
  }
  const decision = verification(item, ambiguous ? 'inconclusive' : result);
  if (decision) {
    return { ...item, ...links, ...decision };
  }
  if (blocker) {
    const fixed = previous.responses?.[index]?.status === 'fixed';
    return {
      ...item,
      ...links,
      ...carriedDecision(result, fixed),
    };
  }
  return linkDecision(item, result, history.length >= 2, links);
}

/** A passing observation cannot erase a failure while the finding is unresolved.
 * Retain a diagnostic attempt when no observation completed on the pinned head.
 * @param {FindingDecision} item - Current and historical observations
 * @param {string} head - Trusted reviewed commit
 * @returns {{primary:Finding['comparison'],passing:Finding['comparison']}} Retained evidence */
export function comparisonEvidence(item, head) {
  const { comparison, priorComparison } = item;
  const pinned = comparisons(item).filter(
    attempt => attempt?.head.sha === head
  );
  const failure = pinned.find(attempt => attempt?.head.exit === 1);
  const pass = pinned.find(attempt => attempt?.head.exit === 0);
  return {
    primary: failure ?? pass ?? comparison ?? priorComparison,
    passing: failure ? pass : undefined,
  };
}

/** Detect a pinned regression even when the scope label sent it to triage.
 * @param {FindingDecision} item - Finding under review
 * @param {Round} round - Review being assessed
 * @param {Round[]} history - Reviewed pins
 * @param {string|undefined} base - Original target
 * @returns {boolean} Whether the head alone failed a focused check */
export function verifiedRegression(item, round, history, base) {
  const previous = previousComparisonHead(history, round.head);
  return sameHeadAttempts(item, history, round.head).some(
    comparison =>
      compare(comparison, round.head, previous, base) === 'fix-regression'
  );
}

/** Keep both completed outcomes from this pin available for independent review.
 * @param {FindingDecision|undefined} prior - Matched finding at the same head
 * @param {Round|undefined} linked - Review that first supplied the current link
 * @param {Pick<FindingDecision,'followupId'>} registry - Visible follow-up link
 * @param {string} head - Trusted reviewed commit
 * @returns {Pick<FindingDecision,'priorComparison'|'priorPassingComparison'|'linkedReview'|'followupId'>} Evidence links */
function linkedEvidence(prior, linked, registry, head) {
  const evidence = prior && comparisonEvidence(prior, head);
  return {
    ...(evidence?.primary && { priorComparison: evidence.primary }),
    ...(evidence?.passing && { priorPassingComparison: evidence.passing }),
    ...(linked && { linkedReview: linked.reviewId }),
    ...registry,
  };
}

/** @param {Finding} item - Newly reported defect
 * @param {string|undefined} result - Comparison outcome
 * @param {boolean} late - At least two completed structured reviews
 * @param {Pick<FindingDecision,'linkedReview'|'linkedFinding'|'followupId'>} links - Historical and registry links
 * @returns {FindingDecision} Finding with the applicable release decision */
function linkDecision(item, result, late, links) {
  const { linkedReview, followupId } = links;
  if (result === 'not-reproduced') {
    return {
      ...item,
      ...links,
      blocks: false,
      rule: linkedReview || followupId ? 'already-fixed' : result,
    };
  }
  const decisionForNew = newFinding(
    item,
    result,
    late,
    Boolean(linkedReview ?? followupId)
  );
  return {
    ...item,
    ...links,
    ...decisionForNew,
    rule:
      followupId && !decisionForNew.blocks
        ? 'tracked-follow-up'
        : decisionForNew.rule,
  };
}

/** Apply evidence and exclusions before considering any historical link.
 * @param {Finding} item - Current finding
 * @param {string|undefined} result - Current observations
 * @returns {{blocks:boolean,rule:string}|undefined} Decision if settled or conflicting */
function verification(item, result) {
  const exclusion = releaseExclusion(item, !result && !item.blocking);
  if (exclusion) {
    return { blocks: false, rule: exclusion };
  }
  if (result === 'inconclusive') {
    return uncertain;
  }
  if (result === 'predates-change') {
    return { blocks: false, rule: result };
  }
  if (
    item.origin === 'out-of-scope' &&
    ((!item.blocking &&
      (result === 'fix-regression' || result === 'branch-defect')) ||
      (!result && item.blocking))
  ) {
    return uncertain;
  }
  if (result === 'fix-regression') {
    return { blocks: true, rule: result };
  }
}

/** @param {string|undefined} result - Comparison outcome
 * @param {boolean} fixed - Author reported the same fingerprint fixed
 * @returns {{blocks:boolean,rule:string}} Decision for a former blocker */
function carriedDecision(result, fixed) {
  if (result === 'not-reproduced') {
    return fixed ? { blocks: false, rule: 'already-fixed' } : uncertain;
  }
  return { blocks: true, rule: 'previous-unfixed' };
}

const serious = new Set([
  'access-control',
  'data-loss',
  'draft-loss',
  'upgrade-break',
  'failing-check',
]);

/** @param {Pick<Finding,'class'|'reachable'>} item - Defect and established reachability
 * @returns {boolean} Whether release policy requires this defect to block */
export function isSerious(item) {
  return (
    item.reachable !== 'multi-actor race' &&
    (serious.has(item.class) ||
      (item.class === 'crash-wedge' &&
        item.reachable === 'ordinary single-user flow'))
  );
}

/** @param {Finding} item - Newly reported defect
 * @param {string|undefined} result - Comparison outcome
 * @param {boolean} late - At least two completed structured reviews
 * @param {boolean} linked - Historical review or registry record exists
 * @returns {{blocks:boolean,rule:string}} Release bar for a new defect */
function newFinding(item, result, late, linked) {
  if (linked && !result && item.blocking) {
    return uncertain;
  }
  const high = highImpact(item);
  if (isSerious(item)) {
    return { blocks: true, rule: 'serious-defect' };
  }
  if (result === 'branch-defect') {
    const rule = reproducedReleaseRule(item, !late);
    if (rule) {
      return { blocks: true, rule };
    }
    return late ? { blocks: false, rule: 'late-finding' } : secondRound(item);
  }
  if (item.origin === 'introduced-by-fix') {
    return uncertain;
  }
  const second = secondRound(item);
  return late && (item.blocking || high || second.blocks) ? uncertain : second;
}

/** @param {Pick<Finding,'severity'|'reachable'>} item - Confirmed impact
 * @returns {boolean} Whether a defect has high impact in normal use */
const highImpact = item =>
  item.reachable === 'ordinary single-user flow' &&
  ['critical', 'high'].includes(item.severity);

/** Apply the reproduced-defect rules when the evidence confirms a failure.
 * @param {Pick<Finding,'class'|'severity'|'reachable'>} item - Confirmed defect
 * @param {boolean} second - Second completed structured review
 * @returns {string|undefined} Release rule for this confirmed defect */
export function reproducedReleaseRule(item, second) {
  if (['theoretical', 'multi-actor race'].includes(item.reachable)) {
    return;
  }
  if (highImpact(item)) {
    return 'reproduced-high-impact';
  }
  if (
    second &&
    (item.class === 'wrong-result' || item.class === 'decision-violation')
  ) {
    return 'reproduced-release-class';
  }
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
