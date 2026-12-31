/** @import {Finding} from './contract.mjs' */

/** @param {string} path - Repository-relative path
 * @returns {boolean} Whether a change here counts as a test or snapshot */
export const testPath = path =>
  /(?:^|\/)(?:tests?|__tests__|__snapshots__|specs?)(?:\/|$)|\.(?:test|spec)\.[^/]+$|\.snap$/.test(
    path
  );

const correctness = new Set(['wrong-result', 'decision-violation']);
const releaseClasses = new Set([
  ...correctness,
  'access-control',
  'data-loss',
  'draft-loss',
  'upgrade-break',
  'crash-wedge',
  'failing-check',
]);

/** @typedef {Finding & {blocks:boolean,rule:string,linkedReview?:string,linkedFinding?:string,followupId?:string,followupOpen?:string,priorComparison?:Finding["comparison"],priorPassingComparison?:Finding["comparison"]}} FindingDecision */

/** Find candidates for a carried blocker, preferring its fingerprint and then its symbol.
 * @template {Pick<Finding,'id'|'class'|'location'>} T
 * @param {Finding} item - Validated finding
 * @param {readonly T[]} prior - Previous blockers
 * @returns {T[]} Candidates at the strongest matching level
 */
export function blockerCandidates(item, prior) {
  const exact = prior.find(entry => entry.id === item.id);
  if (exact) {
    return [exact];
  }
  if (item.origin !== 'previous-unfixed') {
    return [];
  }
  const inFile = prior.filter(
    entry => entry.location.file === item.location.file
  );
  const sameSymbol = inFile.filter(
    entry => entry.location.symbol === item.location.symbol
  );
  if (sameSymbol.length) {
    return sameSymbol;
  }
  const sameClass = inFile.find(entry => entry.class === item.class);
  return sameClass ? [sameClass] : [];
}

/** @param {Finding} item - Current finding
 * @param {boolean} baseConfirmed - Whether the out-of-scope claim can stand
 * @returns {string|undefined} Release exclusion, if any */
export function releaseExclusion(item, baseConfirmed) {
  if (baseConfirmed && item.origin === 'out-of-scope') {
    return 'out-of-scope';
  }
  if (item.reachable === 'multi-actor race') {
    return 'concurrent-actors';
  }
}

/** @param {Finding} item - Finding of the full initial review
 * @returns {Pick<FindingDecision,'blocks'|'rule'>} Whether it blocks, and why */
const firstVerdict = item => {
  if (item.class === 'test-gap' && item.origin === 'pre-existing-in-branch') {
    return { blocks: false, rule: 'missing-coverage' };
  }
  return correctness.has(item.class)
    ? { blocks: true, rule: 'release-correctness' }
    : { blocks: item.blocking, rule: 'full-review' };
};

/** Apply the owner's release bar before considering whether an issue recurred.
 * After the first review only a carried blocker, a regression of the fix or a
 * release class that is reproduced or high impact in an ordinary flow can
 * block, so later rounds cannot widen the scope.
 * @param {Finding} item - Validated finding
 * @param {boolean} first - Full initial review
 * @param {readonly Pick<Finding,'id'|'class'|'location'>[]} prior - Previous blockers
 * @returns {FindingDecision} Auditable verdict */
export function classify(item, first, prior) {
  const { reachable, origin, severity, reproduction } = item;
  /** @param {boolean} blocks - Daemon verdict
   * @param {string} rule - Stable policy reason
   * @returns {FindingDecision}
   * The finding annotated with the release decision and its basis.
   */
  const result = (blocks, rule) => ({ ...item, blocks, rule });
  const exclusion = releaseExclusion(item, true);
  if (exclusion) {
    return result(false, exclusion);
  }
  if (
    item.class === 'failing-check' &&
    reproduction &&
    reachable !== 'theoretical'
  ) {
    return result(true, 'reproduced-release-class');
  }
  if (first) {
    return { ...item, ...firstVerdict(item) };
  }
  const candidates = blockerCandidates(item, prior);
  if (candidates.length > 1) {
    return result(true, 'inconclusive');
  }
  if (candidates.length) {
    return result(true, 'previous-unfixed');
  }
  if (origin === 'introduced-by-fix') {
    return result(true, 'introduced-by-fix');
  }
  if (
    reproduction &&
    releaseClasses.has(item.class) &&
    reachable !== 'theoretical'
  ) {
    return result(true, 'reproduced-release-class');
  }
  if (
    releaseClasses.has(item.class) &&
    reachable === 'ordinary single-user flow' &&
    ['critical', 'high'].includes(severity)
  ) {
    return result(true, 'high-impact-ordinary-flow');
  }
  return result(false, 'below-release-bar');
}

/** @param {number[]} counts - Blockers in completed rounds
 * @param {number} softLimit - Maximum rounds before independent triage
 * @returns {boolean} Whether the round history calls for an independent triage.
 */
export function needsTriage(counts, softLimit) {
  return (
    counts.length >= softLimit ||
    (counts.length >= 3 && counts.slice(-3).every(n => n === 1 || n === 2))
  );
}

/**
 * @param {Finding} item - Finding with location
 * @returns {string}
 * The grouping key for findings that share a class and component.
 */
const groupKey = item => JSON.stringify([item.class, item.location.component]);

/** Collect all known sites in recurring blocker classes within their component.
 * @param {FindingDecision[][]} rounds - Valid review rounds
 * @param {boolean} [forced] - Owner requested a sweep
 * @returns {FindingDecision[]}
 * Matching sites, deduplicated across rounds by finding ID.
 */
export function sweepSites(rounds, forced = false) {
  const current = rounds.at(-1)?.filter(item => item.blocks) ?? [];
  const selected = new Set(
    current
      .map(groupKey)
      .filter(
        key =>
          forced ||
          rounds.filter(round =>
            round.some(item => item.blocks && groupKey(item) === key)
          ).length >= 2
      )
  );
  return [
    ...new Map(
      rounds
        .flat()
        .filter(item => selected.has(groupKey(item)))
        .map(item => [item.id, item])
    ).values(),
  ];
}

/**
 * @param {Finding} item - Finding to render
 * @returns {string}
 * A compact location, suggestion and reproduction for the report.
 */
export const describe = item =>
  `${item.class} · ${item.location.file}:${item.location.line} (${item.location.symbol}): ${item.suggestion}\nReproduction: ${item.reproduction ?? 'Unavailable'}`;

/**
 * @param {number[]} counts - Completed rounds
 * @returns {"converging" | "diverging" | "flat"}
 * The direction of the blocker count across the available rounds.
 */
export function trend(counts) {
  const change = (counts.at(-1) ?? 0) - (counts[0] ?? 0);
  if (change === 0) {
    return 'flat';
  }
  return change < 0 ? 'converging' : 'diverging';
}
