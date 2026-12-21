import { z } from 'zod';

import { conflict } from '#core/errors.mjs';

import { hostRequest } from './http.mjs';
import { parseRemote } from './remote.mjs';

const requirements = z.object({
  checks: z.array(
    z.object({ context: z.string(), app_id: z.number().nullable() })
  ),
});
const runs = z.object({
  check_runs: z.array(
    z.object({
      name: z.string(),
      app: z.object({ id: z.number() }),
      conclusion: z.string().nullable(),
    })
  ),
});
const statuses = z.object({
  statuses: z.array(z.object({ context: z.string(), state: z.string() })),
});

/** Require a positive result for each protected context, including its app binding.
 * @param {z.infer<typeof requirements>} required - Protected branch checks
 * @param {z.infer<typeof runs>} results - Latest runs
 * @param {z.infer<typeof statuses>} legacy - Latest commit statuses */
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

/** @param {string} source - Project remote
 * @param {string} base - Protected branch
 * @param {string} sha - Candidate
 * @param {import('./types.d.ts').Transport|null} transport - Project credentials */
export async function requiredCI(source, base, sha, transport) {
  const repo = parseRemote(source);
  if (repo?.host !== 'github.com' || !/^[-\w.]+\/[-\w.]+$/.test(repo.path)) {
    throw conflict('Required CI needs a GitHub.com project');
  }
  const token =
    transport?.kind === 'https' && transport.host === repo.host
      ? transport.password
      : null;
  /** @param {string} path - Repository API resource */
  const get = async path => {
    const response = await hostRequest(
      globalThis.fetch,
      `https://api.github.com/repos/${repo.path}/${path}`,
      { token }
    );
    if (response.status !== 200) {
      throw conflict(
        `Cannot read protected branch checks (HTTP ${response.status})`
      );
    }
    return response.body;
  };
  return requiredContexts(get, base, sha);
}

/**
 * Evaluate the protected branch's requirements against the exact candidate.
 * @param {(path:string)=>Promise<any>} get - Bound repository API
 * @param {string} base - Protected branch
 * @param {string} sha - Candidate commit
 * @returns {Promise<boolean>} Whether each required check passed
 */
export async function requiredContexts(get, base, sha) {
  const required = await get(
    `branches/${encodeURIComponent(base)}/protection/required_status_checks`
  );
  const checks = await get(`commits/${sha}/check-runs?per_page=100`);
  const status = await get(`commits/${sha}/status?per_page=100`);
  return passed(
    requirements.parse(required),
    runs.parse(checks),
    statuses.parse(status)
  );
}
