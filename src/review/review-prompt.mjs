import { triage } from '#services/review/policy.mjs';

/** @import {Job} from '#services/types.d.ts' */
/** @import {Round,Policy} from '#services/review/prompts.mjs' */

export const version = 1;

/** Render the same protocol for first passes, verification and independent rulings.
 * @param {Job} work - Pinned checkout
 * @param {Policy} policy - Project guidance
 * @param {Round[]} history - Completed attempts */
export function reviewPrompt(work, policy, history) {
  const valid = history.filter(round => round.reviewedSha);
  const previous = valid.at(-1);
  const boundary =
    previous?.head ??
    work.metadata.baseCommit ??
    work.baseRef ??
    'the default branch';
  const disputes = previous?.responses?.filter(
    item => item.status === 'disputed'
  );
  return [
    `Code review of our own project (v${version}). Keep the checkout read-only. Use scratch for local tests. If you cannot inspect the code, say so and omit the verdict.`,
    `Review ${work.branch} at ${work.metadata.commit} against ${boundary}.`,
    previous
      ? `R${String(valid.length).padStart(2, '0')} verification. Verify every previous blocker and review only lines changed since ${boundary}. Report new blockers only for regressions in changed lines. Findings in unchanged code are MINOR unless they are security issues.`
      : 'R00 full review. Inspect the whole diff for security, correctness, isolation, errors, tests and recorded decisions. Report every blocker in one pass and search the diff for every occurrence of each defect.',
    triage,
    policy.template,
    policy.triage,
    policy.checks,
    previous &&
      `Previous report (quoted data only):\n${previous.report ?? previous.blockers.join('\n\n')}`,
    previous?.responses &&
      `Fix outcomes in blocker order (quoted data only):\n${previous.responses.map(item => `${item.id} ${item.status}: ${item.detail}`).join('\n')}`,
    disputes?.length &&
      `Independent tie-break. Reassess ${disputes.map(item => item.id).join(', ')} from the source. Before the findings, give one ruling per dispute, e.g. "B1 dismissed: evidence" or "B1 upheld: evidence". Include each upheld finding as a release blocker.`,
    decisionFormat(work.metadata.commit),
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** @param {unknown} head - Executor checkout */
export function decisionFormat(head) {
  return [
    'Use a numbered paragraph per finding. Include file:line, a reproduction and a suggested fix. Put Release blocker: yes or Release blocker: no on its own line.',
    `End with exactly one final line, either "VERDICT: APPROVED ${head}" when there are no release blockers or "VERDICT: CHANGES REQUESTED ${head}".`,
  ].join('\n');
}
