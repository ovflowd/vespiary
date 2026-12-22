import { z } from 'zod';

import { VespiaryError, conflict, isVespiaryError } from '#core/errors.mjs';
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Entry} from './merge.mjs' */
/** @import {policyFor} from './queue-policy.mjs' */
/** Failures of the tested commit, unlike those of the base below it. The gate
 * is `job` if the checks reported no result, and `baseline` if the target
 * fails them too.
 * @param {string} message - Failed checks
 * @param {'regression'|'baseline'|'job'} gate - How the checks failed */
const gateFailure = (message, gate) =>
  new VespiaryError('E_CONFLICT', message, { details: { gate } });

/** @param {unknown} error - Failure while comparing checks
 * @returns {'regression'|'baseline'|'job'|undefined} How the tested commit failed */
export const failedGate = error =>
  isVespiaryError(error) ? /** @type {any} */ (error.details)?.gate : undefined;

/** @param {string[]} baseline - One fingerprint per check
 * @param {string[]} result - Same commands on the proposed commit */
export const regressions = (baseline, result) =>
  result.flatMap((v, i) => (v === 'ok' || baseline[i] === v ? [] : [i + 1]));

/** @param {import('#services/types.d.ts').Job} job - Finished integration
 * @param {Entry} e - Expected base
 * @param {string} sourceHash - Original remote
 * @param {string} method - History policy */
export function validateIntegration(job, e, sourceHash, method) {
  const m = job.metadata;
  verifyRange(m, e);
  verifyComparison(m, method);
  if (
    job.state !== 'succeeded' ||
    !/^INTEGRATED(?:\r?\n|$)/.test(job.resultSummary ?? '') ||
    m.committed !== true ||
    m.pushed !== true ||
    !z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .safeParse(m.commit).success ||
    (method === 'squash' ? m.commits !== 1 : !(m.commits > 0)) ||
    m.baseCommit !== e.base ||
    !z
      .string()
      .regex(/^(?!-)(?!.*\.\.)[\w./-]+$/)
      .safeParse(m.mergeBranch).success ||
    m.mergeSource !== sourceHash
  ) {
    throw conflict(
      job.error ?? job.pushError ?? job.resultSummary ?? 'Integration failed'
    );
  }
  e.branch = m.mergeBranch;
  e.candidate = m.commit;
}
/** @param {ModuleContext} ctx - Leader
 * @param {Entry} e - Work
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - Checks
 * @param {string} sourceHash - Original remote */
export async function compare(ctx, e, policy, sourceHash) {
  const count = policy.checks.length;
  const { jobs } = ctx.services;
  if (count && e.checks?.length !== 2) {
    throw conflict('Missing check jobs');
  }
  const reports = [];
  for (const id of e.checks ?? []) {
    const job = await jobs.get(id);
    if (['queued', 'leased', 'running'].includes(job.state)) {
      return;
    }
    const report = z
      .array(z.string().regex(/^(?:ok|[1-9]\d*-[a-f0-9]{64})$/))
      .length(count)
      .safeParse(job.metadata.mergeReport);
    if (
      job.state !== 'succeeded' ||
      !report.success ||
      job.metadata.baseCommit !== [e.base, e.candidate][reports.length] ||
      job.metadata.mergeSource !== sourceHash
    ) {
      const reason = job.error ?? 'Missing check results';
      // A setup error parks the job just like a lost node does, so the job
      // state cannot tell whether the commit is at fault.
      throw reports.length ? gateFailure(reason, 'job') : conflict(reason);
    }
    reports.push(report.data);
  }
  evaluate(e, reports, policy);
}
/** @param {Entry} e - Candidate
 * @param {string[][]} reports - Baseline and candidate
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - Check requirements */
function evaluate(e, reports, policy) {
  e.checkedHead = e.candidate;
  e.checkedBase = e.base;
  e.results = reports[1] ?? [];
  e.baseline = reports[0] ?? [];
  if (policy.pauseOnRedBase && e.baseline.some(v => v !== 'ok')) {
    throw conflict('Base checks failed');
  }
  const { baseline, results } = e;
  const inherited = policy.allowBaselineFailures
    ? []
    : regressions([], results).filter(i => baseline[i - 1] !== 'ok');
  const failures = regressions(baseline, results).filter(
    i => !inherited.includes(i)
  );
  const reasons = [
    failures.length && `New failures in checks ${failures.join(', ')}`,
    inherited.length &&
      `The target itself fails checks ${inherited.join(', ')}, which this queue does not allow. Fix the target first`,
  ].filter(Boolean);
  if (reasons.length) {
    throw gateFailure(
      reasons.join('. '),
      inherited.length ? 'baseline' : 'regression'
    );
  }
  e.state = 'needs decision';
}

/** An older executor compared only the net change of a repaired rebase.
 * @param {import('#services/types.d.ts').Job['metadata']} m - Integration evidence
 * @param {string} method - History policy */
function verifyComparison({ replay }, method) {
  if (method === 'rebase' && replay?.equivalent === false && !replay.applied) {
    throw conflict(
      'The repair was not compared commit by commit. Retry to build a new candidate'
    );
  }
}

/** @param {import('#services/types.d.ts').Job['metadata']} m - Integration evidence
 * @param {Entry} e - Expected range */
function verifyRange(m, e) {
  // Entries from before the upgrade may hold a candidate written by an agent,
  // and the range can shrink after a candidate was built from the wider one.
  if (
    m.deterministic !== true ||
    !e.reviewedBase ||
    m.reviewedBase !== e.reviewedBase ||
    m.mergeHead !== e.head
  ) {
    throw conflict(
      'Missing or mismatched reviewed range. Retry to build a new candidate'
    );
  }
}
