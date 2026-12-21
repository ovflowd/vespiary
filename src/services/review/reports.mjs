import { z } from 'zod';

import { parseFindings } from '#src/review/contract.mjs';
import { classify, describe } from '#src/review/convergence.mjs';

import { RESULT_TEXT_MAX } from '../constants.mjs';
import { parseVerdict, sha } from './verdict.mjs';

const finalLine =
  /^VERDICT: (APPROVED|CHANGES REQUESTED) ([0-9a-f]{40}(?:[0-9a-f]{24})?)$/;
const report = z.string().max(RESULT_TEXT_MAX).trim().min(1);

/** Only a final, exact decision can approve managed work. Cross-check all
 * severity, refusal and commit evidence using the manual review parser.
 * @param {unknown} raw - Whole provider response
 * @param {unknown} expected - Parent commit
 * @param {unknown} actual - Executor checkout */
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
 * @param {unknown} raw - Whole provider response
 * @param {unknown} expected - Parent commit
 * @param {unknown} actual - Executor checkout
 * @param {unknown} paths - Executor diff */
export function findingsVerdict(raw, expected, actual, paths) {
  const text = report.safeParse(raw).data;
  const reviewedSha = sha.safeParse(expected).data;
  if (!text || !reviewedSha || actual !== reviewedSha) {
    return;
  }
  const findings = parseFindings(text, reviewedSha, paths);
  if (!findings) {
    return;
  }
  const decisions = findings.map(item => classify(item, true, []));
  const blockers = decisions.filter(item => item.blocks).map(describe);
  return {
    verdict: blockers.length ? 'CHANGES REQUESTED' : 'APPROVED',
    reviewedSha,
    blockers,
    minors: decisions.filter(item => !item.blocks).map(describe),
  };
}

const outcome = z
  .string()
  .regex(/^B[1-9]\d* (fixed|disputed|dismissed|upheld): \S.*$/);
/** Require exactly one named test or evidence line for each expected id.
 * @param {unknown} text - Full answer
 * @param {string[]} ids - Assigned blocker ids
 * @param {boolean} [ruling] - Independent resolution */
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
      /^(none|n\/a|todo|unknown)$/i.test(detail)
    ) {
      return;
    }
    items.set(id, { id, status, detail });
  }
  if (items.size === ids.length && ids.every(id => items.has(id))) {
    return ids.map(id => items.get(id));
  }
}
