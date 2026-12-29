import { z } from 'zod';

import { validateFindings } from '#src/review/contract.mjs';
import { classify, describe } from '#src/review/convergence.mjs';

import { RESULT_TEXT_MAX } from '../constants.mjs';
import { parseVerdict } from './verdict.mjs';

/** @import { FindingDecision } from '#src/review/convergence.mjs' */

const finalLine =
  /^VERDICT: (APPROVED|CHANGES REQUESTED) ([0-9a-f]{40}(?:[0-9a-f]{24})?)$/;
const report = z.string().max(RESULT_TEXT_MAX).trim().min(1);

/** Only a final, exact decision can approve managed work. Cross-check all
 * severity, refusal and commit evidence using the manual review parser.
 * @param {unknown} raw - Whole provider response
 * @param {unknown} expected - Parent commit
 * @param {unknown} actual - Executor checkout
 * @returns {ReturnType<typeof parseVerdict>} The verdict, which is invalid
 * unless every check agrees. */
export function structuredVerdict(raw, expected, actual) {
  const lines = report.safeParse(raw).data?.split(/\r?\n/) ?? [];
  const match = finalLine.exec(lines.pop() ?? '');
  if (
    match &&
    match[2] === expected &&
    !lines.some(line => /^VERDICT:/i.test(line.trim()))
  ) {
    const result = parseVerdict(
      [match[1], ...lines].join('\n'),
      expected,
      actual
    );
    if (result.verdict === match[1]) {
      return result;
    }
  }
  return parseVerdict('', expected, actual);
}

/** Converge-mode reviewers end with a findings block instead of a verdict
 * line. Without round history every finding is judged as a full review.
 * @param {string} raw - Whole provider response
 * @param {unknown} expected - Parent commit
 * @param {unknown} actual - Executor checkout
 * @param {unknown} paths - Executor diff
 * @returns {ReturnType<typeof parseVerdict> & { findings?: FindingDecision[], reviewFailure?: string, ignoredReviewFiles?: string[] }}
 * Verdict derived from which findings block. */
export function findingsVerdict(raw, expected, actual, paths) {
  const { findings, reason, ignoredReviewFiles } = validateFindings(
    raw,
    expected,
    paths,
    actual
  );
  if (!findings) {
    return { ...parseVerdict('', expected, actual), reviewFailure: reason };
  }
  const reviewedSha = String(expected);
  const decisions = findings.map(item => classify(item, true, []));
  const blockers = decisions.filter(item => item.blocks).map(describe);
  return {
    ...(ignoredReviewFiles && { ignoredReviewFiles }),
    verdict: blockers.length ? 'CHANGES REQUESTED' : 'APPROVED',
    reviewedSha,
    blockers,
    minors: decisions.filter(item => !item.blocks).map(describe),
    findings: decisions,
  };
}

/** Allow individual format tokens quoted as code within real evidence.
 * @param {string} detail - Test name or evidence after the status
 * @returns {boolean} Whether the agent left a template unfilled.
 */
function missingEvidence(detail) {
  const prose = detail.replaceAll(/`(?:%s|\$\{[^{}]+\})`/g, '').trim();
  return (
    !prose ||
    /^(none|n\/a|todo|unknown|test name|evidence)$/i.test(prose) ||
    /%s\b|\$\{[^{}]+\}/.test(prose)
  );
}

const outcome = z
  .string()
  .regex(/^B[1-9]\d* (fixed|disputed|dismissed|upheld): \S.*$/);
/** Require exactly one named test or evidence line for each expected id.
 * @param {unknown} text - Full answer
 * @param {string[]} ids - Assigned blocker ids
 * @param {boolean} [ruling] - Independent resolution
 * @returns {{ id: string, status: string, detail: string }[] | undefined} One
 * outcome per id, or undefined when the report is incomplete. */
export function outcomes(text, ids, ruling = false) {
  const lines = report.safeParse(text).data?.split(/\r?\n/) ?? [];
  const allowed = ruling ? ['dismissed', 'upheld'] : ['fixed', 'disputed'];
  const items = new Map();
  for (const raw of lines) {
    const line = raw.trim();
    if (!/^B\d+\b/.test(line)) {
      continue;
    }
    const [id, label] = line.split(' ');
    const status = label?.slice(0, -1);
    const detail = line.slice(line.indexOf(': ') + 2);
    if (
      !outcome.safeParse(line).success ||
      !allowed.includes(status) ||
      items.has(id) ||
      missingEvidence(detail)
    ) {
      return;
    }
    items.set(id, { id, status, detail });
  }
  if (items.size === ids.length && ids.every(id => items.has(id))) {
    return ids.map(id => items.get(id));
  }
}
