import { z } from 'zod';

import { conflict, VespiaryError } from '#core/errors.mjs';

import { pages, recordPage } from './github-pages.mjs';

const context = z.string().regex(/\S/);
const app = z.union([z.int().positive(), z.literal(-1)]).nullable();
const requirements = z.object({
  checks: z.array(z.object({ context, app_id: app })),
});
const branchRule = z.object({
  type: z.string().regex(/^[a-z][a-z0-9_]*$/),
  parameters: z.unknown().optional(),
});
const parameters = z.object({
  required_status_checks: z.array(
    z.object({ context, integration_id: app.optional() })
  ),
});

/** A person may be asked, but missing protection cannot satisfy mandatory CI. */
export class NoRequiredChecks extends VespiaryError {
  /** @param {string} base - Target branch */
  constructor(base) {
    super(
      'E_CONFLICT',
      `The protection of ${base} names no required check. Add a required status check in a GitHub ruleset or classic branch protection, or turn off waitForRequiredCI for personal approvals.`
    );
  }
}

/** A complete report shows a protected check failed. */
export class RequiredCIFailed extends VespiaryError {
  /** @param {string} name - Failed check */
  constructor(name) {
    super('E_CONFLICT', `Required CI failed: ${name}`);
  }
}

/** Collect every binding, even when two apps report the same context.
 * @param {(path:string)=>Promise<any>} get - Bound repository API
 * @param {string} base - Target branch
 * @param {boolean} named - Whether a standing approval needs a named check
 * @param {boolean} [protectWorkflows] - Refuse cancellation with required workflows
 * @returns {Promise<z.infer<typeof requirements>>} All required checks
 */
export async function requiredChecks(
  get,
  base,
  named,
  protectWorkflows = false
) {
  const branch = encodeURIComponent(base);
  const classic = await get(
    `branches/${branch}/protection/required_status_checks`
  );
  const checks =
    classic === undefined ? [] : requirements.parse(classic).checks;
  const active = await pages(get, `rules/branches/${branch}?`, branchRule);
  for (const rule of active) {
    if (protectWorkflows && rule.type === 'workflows') {
      throw conflict('Required workflows apply to this branch');
    }
    if (rule.type !== 'required_status_checks') {
      continue;
    }
    const required = parameters.parse(rule.parameters);
    for (const check of required.required_status_checks) {
      checks.push({
        context: check.context,
        app_id: check.integration_id ?? null,
      });
    }
  }
  // An explicitly empty classic rule has always allowed personal approval.
  if (!checks.length && (named || classic === undefined)) {
    throw new NoRequiredChecks(base);
  }
  return { checks };
}

/** @param {(path:string)=>Promise<any>} get - Bound repository API
 * @param {string} base - Target branch
 * @returns {Promise<boolean>} Whether its protection names any check */
export async function namesChecks(get, base) {
  try {
    const { checks } = await requiredChecks(get, base, true);
    return checks.length > 0;
  } catch (error) {
    if (error instanceof NoRequiredChecks) {
      return false;
    }
    throw error;
  }
}

const runs = z.object({
  total_count: z.int().nonnegative().optional(),
  check_runs: z.array(
    z.object({
      id: z.int().optional(),
      name: z.string(),
      app: z.object({ id: z.number() }),
      conclusion: z.string().nullable(),
      status: z.unknown().optional(),
    })
  ),
});
const statuses = z.object({
  total_count: z.int().nonnegative().optional(),
  statuses: z.array(z.object({ context: z.string(), state: z.string() })),
});

/** A successful GitHub response did not establish the complete result set. */
export class IncompleteResults extends VespiaryError {
  /** @param {string} path - Results endpoint */
  constructor(path) {
    super(
      'E_UNAVAILABLE',
      `GitHub returned incomplete results for ${path}. Retry the required CI check.`
    );
  }
}

/** Read a stable set of results before evaluating any required context.
 * @template {{total_count?: number}} Page
 * @template T
 * @param {(path:string)=>Promise<any>} get - Bound repository API
 * @param {{path:string, schema:z.ZodType<Page>}} endpoint - Commit endpoint and response
 * @param {(page:Page)=>T[]} items - Results in one page
 * @param {(item:T)=>string|number} identity - Identify duplicate results
 * @returns {Promise<T[]>} Complete results
 */
export async function resultsFor(get, { path, schema }, items, identity) {
  const rows = [];
  const seen = new Set();
  let total;
  for (let page = 1; ; page++) {
    const raw = await get(
      `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`
    );
    const data = schema.safeParse(raw);
    if (!data.success) {
      break;
    }
    const { total_count: count } = data.data;
    const batch = items(data.data);
    if (page === 1) {
      total = count;
    }
    if (
      count !== total ||
      batch.length > 100 ||
      !recordPage(seen, batch.map(identity))
    ) {
      break;
    }
    rows.push(...batch);
    if (total === undefined ? batch.length < 100 : rows.length === total) {
      return rows;
    }
    if (batch.length < 100 || total === undefined || rows.length > total) {
      break;
    }
  }
  throw new IncompleteResults(path);
}

/** @typedef {z.infer<typeof requirements>['checks'][number]} Requirement */
/** @typedef {{missing:Requirement[], reported:Requirement[], any:boolean, pending?:{name:string,id?:number,state:'queued'|'running'|'pending'}}} Observation */

/** @param {Requirement} check - Required name and optional app
 * @param {z.infer<typeof runs>['check_runs'][number]} run - Candidate report
 * @returns {boolean} Whether the run counts for this requirement */
const matchesRun = (check, run) =>
  run.name === check.context &&
  (!check.app_id || check.app_id === -1 || run.app.id === check.app_id);

/** Require a positive result for each protected context, including its app binding.
 * @param {z.infer<typeof requirements>} required - Protected branch checks
 * @param {z.infer<typeof runs>} results - Latest runs
 * @param {z.infer<typeof statuses>} legacy - Latest commit statuses
 * @returns {boolean}
 * False if any required app-bound context is missing or unsuccessful.
 */
export function passed(required, results, legacy) {
  let ready = true;
  for (const check of required.checks) {
    const matches = results.check_runs.filter(run => matchesRun(check, run));
    const status = legacy.statuses.find(item => item.context === check.context);
    if (
      matches.some(
        run =>
          run.conclusion &&
          !['success', 'neutral', 'skipped'].includes(run.conclusion)
      ) ||
      ['failure', 'error'].includes(status?.state ?? '')
    ) {
      throw new RequiredCIFailed(check.context);
    }
    if (
      matches.some(run => !run.conclusion) ||
      (status && status.state !== 'success') ||
      (!matches.length && (!status || Number(check.app_id) > 0))
    ) {
      ready = false;
    }
  }
  return ready;
}

/** Record only complete reports, including checks optional at the time.
 * @param {Requirement[]} checks - Protected and selected contexts
 * @param {z.infer<typeof runs>['check_runs']} checkRuns - Candidate check runs
 * @param {z.infer<typeof statuses>['statuses']} commitStatuses - Candidate statuses
 * @param {{observe?: (result:Observation)=>void,presenceOnly:boolean}} options - How to use the reports
 * @returns {boolean} Whether the presence-only requirement still waits */
function observeResults(
  checks,
  checkRuns,
  commitStatuses,
  { observe, presenceOnly }
) {
  if (!observe && !presenceOnly) {
    return false;
  }
  const missing = checks.filter(
    check =>
      !checkRuns.some(run => matchesRun(check, run)) &&
      (Number(check.app_id) > 0 ||
        !commitStatuses.some(status => status.context === check.context))
  );
  if (observe) {
    /** @type {Requirement[]} */
    const reported = [
      ...new Set([
        ...checkRuns.map(run => run.name),
        ...commitStatuses.map(status => status.context),
      ]),
    ].map(name => ({ context: name, app_id: null }));
    reported.push(
      ...checkRuns.map(run => ({ context: run.name, app_id: run.app.id }))
    );
    const active = checkRuns.filter(
      run =>
        run.conclusion === null && checks.some(check => matchesRun(check, run))
    );
    const run = active.find(item => item.status === 'queued') ?? active[0];
    const state = run?.status === 'in_progress' ? 'running' : 'pending';
    const status = commitStatuses.find(
      item =>
        item.state === 'pending' &&
        checks.some(
          check =>
            check.context === item.context &&
            (Number(check.app_id) <= 0 ||
              checkRuns.some(result => matchesRun(check, result)))
        )
    );
    /** @type {Observation['pending']} */
    const pending = run
      ? {
          name: run.name,
          id: run.id,
          state: run.status === 'queued' ? 'queued' : state,
        }
      : status && { name: status.context, state: 'pending' };
    observe({
      missing,
      reported,
      any: reported.length > 0,
      ...(pending && !presenceOnly && { pending }),
    });
  }
  return presenceOnly && missing.length > 0;
}

/**
 * Evaluate the protected branch's requirements against the exact candidate.
 * @param {(path:string)=>Promise<any>} get - Bound repository API
 * @param {string} base - Protected branch
 * @param {string} sha - Candidate commit
 * @param {boolean|{named?:boolean,selected?:string[],advisory?:boolean,protectedCI?:boolean,presenceOnly?:boolean,observe?:(result:Observation)=>void}} [options] - Grants need a named
 * host rule even with additional project checks. Presence alone can satisfy a
 * protected check for an individual approval under optional CI. Advisory reads
 * report failures before waits.
 * @returns {Promise<boolean>} Whether each required check passed
 */
export async function requiredContexts(get, base, sha, options = false) {
  const {
    named = false,
    selected = [],
    advisory = false,
    protectedCI = false,
    presenceOnly = false,
    observe,
  } = typeof options === 'boolean' ? { named: options } : options;
  /** @type {z.infer<typeof requirements>} */
  let rule = { checks: [] };
  if (named || protectedCI || !selected.length) {
    rule = await requiredChecks(get, base, named);
  }
  const check_runs = await resultsFor(
    get,
    { path: `commits/${sha}/check-runs`, schema: runs },
    page => page.check_runs,
    ({ status: _status, ...run }) => run.id ?? JSON.stringify(run)
  );
  const legacy = await resultsFor(
    get,
    { path: `commits/${sha}/status`, schema: statuses },
    page => page.statuses,
    status => status.context
  );
  const missing = observeResults(
    [
      ...rule.checks,
      ...selected.map(name => ({ context: name, app_id: null })),
    ],
    check_runs,
    legacy,
    { observe, presenceOnly }
  );
  if (missing) {
    return false;
  }
  // Presence alone satisfies protection for an individual approval.
  const protection = presenceOnly ? { checks: [] } : rule;
  if (advisory) {
    const protectedPassed = passed(
      protection,
      { check_runs },
      { statuses: legacy }
    );
    const selectedPassed = previewSelected(selected, check_runs, legacy);
    return protectedPassed && selectedPassed;
  }
  return checkResults(protection, selected, check_runs, legacy);
}

/** A preview keeps looking for a definitive failure after an unreported or
 * pending check, also among the project-selected ones.
 * @param {string[]} selected - Project-selected checks
 * @param {z.infer<typeof runs>['check_runs']} checkRuns - Latest runs
 * @param {z.infer<typeof statuses>['statuses']} legacy - Latest commit statuses
 * @returns {boolean} Whether all selected checks succeeded
 */
function previewSelected(selected, checkRuns, legacy) {
  let ready = true;
  for (const name of selected) {
    const conclusions = checkRuns
      .filter(run => run.name === name)
      .map(run => run.conclusion);
    const states = legacy
      .filter(item => item.context === name)
      .map(item => item.state);
    if (
      conclusions.some(result => result && result !== 'success') ||
      states.some(state => ['error', 'failure'].includes(state))
    ) {
      throw new RequiredCIFailed(name);
    }
    const reports = [...conclusions, ...states];
    if (!reports.length || reports.some(result => result !== 'success')) {
      ready = false;
    }
  }
  return ready;
}

/** @param {z.infer<typeof requirements>} rule - Branch protection
 * @param {string[]} selected - Additional checks
 * @param {z.infer<typeof runs>['check_runs']} check_runs - Complete check runs
 * @param {z.infer<typeof statuses>['statuses']} legacy - Commit statuses
 * @returns {boolean} Whether all requirements are met */
function checkResults(rule, selected, check_runs, legacy) {
  const reports = selected.map(name => ({
    name,
    results: [
      ...check_runs.filter(run => run.name === name).map(run => run.conclusion),
      ...legacy.filter(item => item.context === name).map(item => item.state),
    ],
  }));
  const missing = reports.filter(
    ({ results }) =>
      !results.length || results.some(result => result !== 'success')
  );
  // Preserve every binding and the usual handling of mixed failures. Only
  // an explicit message failure with the other checks green can be rebuilt.
  const onlyMessages = missing.every(
    ({ name, results }) =>
      messageCheck.test(name) && results.some(result => result === 'failure')
  );
  try {
    if (!passed(rule, { check_runs }, { statuses: legacy })) {
      return false;
    }
  } catch (error) {
    const other = rule.checks.filter(
      check => !messageCheck.test(check.context)
    );
    if (
      onlyMessages &&
      other.length < rule.checks.length &&
      passed({ checks: other }, { check_runs }, { statuses: legacy })
    ) {
      throw new MessageCheckFailure(
        'E_CONFLICT',
        /** @type {Error} */ (error).message
      );
    }
    throw error;
  }
  if (missing.length && onlyMessages) {
    throw new MessageCheckFailure(
      'E_CONFLICT',
      `Required CI failed: ${missing[0].name}`
    );
  }
  return missing.length === 0;
}

/** Commands or host contexts that check commit subjects. */
export const messageCheck =
  /\b(?:commitlint|commit[-_: ](?:msg|messages?|subjects?)|conventional[-_: ]commits?)\b/i;

/** The host reported a failure confined to commit messages. */
export class MessageCheckFailure extends VespiaryError {}
