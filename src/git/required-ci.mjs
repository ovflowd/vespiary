import { z } from 'zod';

import { conflict } from '#core/errors.mjs';

const requirements = z.object({
  checks: z.array(
    z.object({ context: z.string(), app_id: z.number().nullable() })
  ),
});
const runs = z.object({
  total_count: z.number().optional(),
  check_runs: z.array(
    z.object({
      name: z.string(),
      app: z.object({ id: z.number() }),
      conclusion: z.string().nullable(),
    })
  ),
});
const statuses = z.object({
  total_count: z.number().optional(),
  statuses: z.array(z.object({ context: z.string(), state: z.string() })),
});

/** Require a positive result for each protected context, including its app binding.
 * @param {z.infer<typeof requirements>} required - Protected branch checks
 * @param {z.infer<typeof runs>} results - Latest runs
 * @param {z.infer<typeof statuses>} legacy - Latest commit statuses
 * @returns {boolean}
 * False if any required app-bound context is missing or unsuccessful.
 */
export function passed(required, results, legacy) {
  for (const check of required.checks) {
    const matches = results.check_runs.filter(
      run =>
        run.name === check.context &&
        (!check.app_id || check.app_id === -1 || run.app.id === check.app_id)
    );
    const status = legacy.statuses.find(item => item.context === check.context);
    if (
      matches.some(
        run =>
          run.conclusion &&
          !['success', 'neutral', 'skipped'].includes(run.conclusion)
      ) ||
      ['failure', 'error'].includes(status?.state ?? '')
    ) {
      throw conflict(`Required CI failed: ${check.context}`);
    }
    if (
      matches.some(run => !run.conclusion) ||
      (status && status.state !== 'success') ||
      (!matches.length && (!status || Number(check.app_id) > 0))
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Evaluate the protected branch's requirements against the exact candidate.
 * @param {(path:string)=>Promise<any>} get - Bound repository API
 * @param {string} base - Protected branch
 * @param {string} sha - Candidate commit
 * @param {boolean|string[]} [named] - Require positive proof from branch protection or these exact names
 * @returns {Promise<boolean>} Whether each required check passed
 */
export async function requiredContexts(get, base, sha, named = false) {
  let rule;
  if (!Array.isArray(named)) {
    const required = await get(
      `branches/${encodeURIComponent(base)}/protection/required_status_checks`
    );
    rule = requirements.parse(required);
    if (named && !rule.checks.length) {
      throw conflict(`The protection of ${base} names no required check`);
    }
  }
  const checks = await get(`commits/${sha}/check-runs?per_page=100`);
  const status = await get(`commits/${sha}/status?per_page=100`);
  const latest = runs.parse(checks);
  const legacy = statuses.parse(status);
  const unread =
    Number(latest.total_count) > latest.check_runs.length ||
    Number(legacy.total_count) > legacy.statuses.length;
  if (Array.isArray(named)) {
    return selectedPassed(named, latest, legacy);
  }
  return Boolean(rule && passed(rule, latest, legacy) && !(named && unread));
}

/** @param {string[]} names - Explicit selection
 * @param {z.infer<typeof runs>} latest - Check runs
 * @param {z.infer<typeof statuses>} legacy - Commit statuses
 * @returns {boolean} All matching producers succeeded and none are missing */
function selectedPassed(names, latest, legacy) {
  if (
    latest.total_count !== latest.check_runs.length ||
    legacy.total_count !== legacy.statuses.length
  ) {
    return false;
  }
  return names.every(name => {
    const reports = [
      ...latest.check_runs
        .filter(run => run.name === name)
        .map(run => run.conclusion),
      ...legacy.statuses
        .filter(item => item.context === name)
        .map(item => item.state),
    ];
    return reports.length > 0 && reports.every(result => result === 'success');
  });
}
