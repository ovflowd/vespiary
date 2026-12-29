import { z } from 'zod';

import { resolveQueue } from '#config/sections/merge-queue.mjs';
import { conflict } from '#core/errors.mjs';
import {
  bindReaders,
  checkSelection,
  ruleDigest,
  selection,
  shadowSchema,
} from '#executor/check-selection.mjs';

import { attemptsFor, measure } from './check-shadow-evidence.mjs';
import { getValue, setValue } from './kv.mjs';

/** @import {Checks,Shadow} from '#executor/check-selection.mjs' */
/** @import {Project,QueueDeps,ServiceDeps,SettingsService} from './types.d.ts' */
/** @import {Row} from '#store/types.d.ts' */
/** @typedef {{rule:string,job:string,check:string}} Miss */
/** @typedef {{status:'trusted'|'draft'|'retired',jobs:number,failures:number,probes:number,misses:Miss[],lastJob?:string,omittedTests?:number,subset?:number}} State */
/** @typedef {ServiceDeps & {settings:SettingsService}} Deps */
const namespace = 'check.rules';
const catalog = 'check.catalog';
export const decision = z.strictObject({
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  action: z.enum(['trust', 'retire']),
});

/** Double the evidence for guarded changes. Large kinds and more omissions
 * each raise the floor, as do earlier misses.
 * @param {number} count - Kind size
 * @param {number} omitted - Checks and test files left out
 * @param {number} misses - Earlier misses
 * @param {boolean} guarded - Has path guards
 * @returns {{jobs:number,failures:number,probes:number}} Required evidence */
export function proof(count, omitted, misses, guarded) {
  const risk =
    (1 +
      Math.ceil(Math.log10(1 + count)) +
      Math.ceil(Math.log2(1 + omitted)) +
      2 * misses) *
    (guarded ? 2 : 1);
  return { jobs: 4 * risk, failures: risk, probes: 2 * risk };
}

/** @returns {State} No evidence */
const empty = () => ({
  status: 'draft',
  jobs: 0,
  failures: 0,
  probes: 0,
  misses: [],
});

/** @param {Deps} deps - Primary
 * @param {Project} project - Current project
 * @returns {Promise<Checks>} Effective declarations */
async function declarations(deps, project) {
  const overrides = project.providerOverrides;
  const configured = checkSelection.safeParse(overrides.checkSelection).data;
  if (!configured) {
    return [];
  }
  const defaults = await deps.settings.get('mergeQueue');
  const { checks, checkReaders } = resolveQueue(defaults, overrides);
  const names = configured.checks;
  if (
    names.length !== checks.length ||
    !names.every(c =>
      checks.some(cmd => JSON.stringify(cmd) === JSON.stringify(c.command))
    )
  ) {
    return [];
  }
  return bindReaders(names, checkReaders);
}

/** @param {Deps} deps - Store
 * @param {Project} project - Visible project
 * @returns {Promise<ReturnType<typeof view>[]>} Current proof and misses */
async function rulesFor(deps, project) {
  const checks = await declarations(deps, project);
  const stored = await getValue(deps, namespace, project.id);
  /** @type {Record<string,State>} */
  const states = stored ?? {};
  const listed = await getValue(deps, catalog, project.id);
  /** @type {Shadow['rules']} */
  const rules = listed ?? [];
  return rules.map(row => {
    const digest = ruleDigest(row.rule, checks);
    return view({ ...row, digest }, states[digest] ?? empty(), checks);
  });
}

/** @param {Shadow['rules'][number]} row - One rule
 * @param {State} state - Evidence for this digest
 * @param {Checks} checks - Project commands
 * @returns {Record<string,unknown> & {digest:string,kind:string,status:string,missing:ReturnType<typeof proof>,required:ReturnType<typeof proof>,omittedTests:number,misses:Miss[],proven:boolean}} Public proof */
function view(
  { rule, count, digest, files, omittedTests: measured = 0 },
  state,
  checks
) {
  const omittedTests = Math.max(state.omittedTests ?? 0, measured);
  const omitted = checks.filter(c => !rule.selects.includes(c.name)).length;
  const guarded = Boolean(rule.guards?.length);
  const required = proof(
    count,
    omitted + omittedTests,
    state.misses.length,
    guarded
  );
  const missing = {
    probes: Math.max(0, required.probes - state.probes),
    jobs: Math.max(0, required.jobs - state.jobs),
    failures: Math.max(0, required.failures - state.failures),
  };
  const proven = !state.misses.length && Object.values(missing).every(n => !n);
  return {
    ...rule,
    digest,
    ...state,
    status: !proven && state.status === 'trusted' ? 'draft' : state.status,
    proven,
    missing,
    required,
    count,
    guarded,
    omitted,
    omittedTests,
    subset: state.subset ?? files?.length,
    share: checks.length ? omitted / checks.length : 0,
  };
}

/** @param {Deps} deps - Store, with the project locked
 * @param {Project} project - Project
 * @param {z.output<typeof decision>} change - Confirmed decision
 * @returns {Promise<void>} */
async function decide(deps, project, change) {
  const rules = await rulesFor(deps, project);
  const row = rules.find(r => r.digest === change.digest);
  if (!row) {
    throw conflict('Rule changed. Refresh the project.');
  }
  if (change.action === 'trust' && !row.proven) {
    throw conflict('Rule proof is incomplete.');
  }
  const stored = await getValue(deps, namespace, project.id);
  /** @type {Record<string,State>} */
  const states = stored ?? {};
  states[row.digest] = {
    ...(states[row.digest] ?? empty()),
    status: change.action === 'trust' ? 'trusted' : 'retired',
  };
  await setValue(deps, { namespace, key: project.id, value: states });
}

/** Under the same lease and project locks as the full results, record a
 * draft simulation separately from the trusted selection. Never alter argv.
 * @param {QueueDeps} deps - Primary
 * @param {Row} row - Locked job
 * @param {unknown} input - Satellite or local snapshot
 * @param {unknown} evidence - Actual checks
 * @returns {Promise<object|undefined>} Job diagnostic */
export async function recordShadow(deps, row, input, evidence) {
  const shadow = shadowSchema.safeParse(input).data;
  if (!shadow) {
    return;
  }
  const key = row.project_id;
  const project = await deps.projects.get(key, { idOnly: true, lock: true });
  if (shadow.catalogKnown && !shadow.rules.length) {
    await saveCatalog(deps, key, []);
  }
  const checks = await declarations(deps, project);
  const runs = attemptsFor(row, shadow, evidence);
  if (
    !checks.length ||
    shadow.rules.some(r => ruleDigest(r.rule, checks) !== r.digest)
  ) {
    return { mode: 'full', reason: 'settings changed' };
  }
  const stored = await getValue(deps, namespace, key);
  /** @type {Record<string,State>} */
  const states = stored ?? {};
  const { actual, proposal } = selections(shadow, states, checks);
  const { missed, savedMs, complete, failed } = measure(
    checks,
    runs,
    shadow.base,
    proposal
  );
  /** @type {Miss[]} */
  let misses = [];
  if (proposal.mode === 'selected') {
    misses = await observe(deps, row, states, {
      shadow,
      missed,
      complete,
      failed,
      checks,
      proposal,
    });
    await setValue(deps, { namespace, key, value: states });
  }
  if (shadow.rules.length) {
    await saveCatalog(deps, key, shadow.rules);
  }
  return {
    ...actual,
    inputs: shadow,
    proposal,
    misses,
    savedMs,
    complete,
    results: runs.map(({ index, commandId, code, state, durationMs }) => ({
      index,
      commandId,
      code,
      state,
      durationMs,
    })),
  };
}
/** @param {Deps} deps - Primary
 * @param {string} key - Project id
 * @param {Shadow['rules']} rules - Observed target catalog
 * @returns {Promise<unknown>} Stored catalog */
function saveCatalog(deps, key, rules) {
  return setValue(deps, {
    namespace: catalog,
    key,
    value: rules.map(({ files: _files, omittedTests: _omitted, ...r }) => r),
  });
}

/** @param {QueueDeps} deps - Primary
 * @param {Row} row - Locked job
 * @param {Record<string,State>} states - Digest evidence
 * @param {{shadow:Shadow,missed:string[],complete:boolean,failed:boolean,checks:Checks,proposal:ReturnType<typeof selection>}} input - Measurements
 * @returns {Promise<Miss[]>} New misses */
async function observe(
  deps,
  row,
  states,
  { shadow, missed, complete, failed, checks, proposal }
) {
  const key = row.project_id;
  const misses = [];
  for (const r of shadow.rules) {
    if (!r.paths.length) {
      continue;
    }
    const state = states[r.digest];
    credit(state, r, row.id, { shadow, checks, proposal, complete, failed });
    for (const check of missed) {
      const miss = { rule: r.rule.kind, job: row.id, check };
      misses.push(miss);
      if (state.misses.some(m => m.job === row.id && m.check === check)) {
        continue;
      }
      if (!state.misses.length) {
        await deps.tx.append(
          'alert',
          { kind: 'job', id: row.id },
          {
            kind: 'check.miss',
            level: 'warn',
            projectId: key,
            jobId: row.id,
            text: `Check rule ${r.rule.kind} missed ${check} in ${row.id}. Review the draft.`,
          }
        );
      }
      state.misses.push(miss);
      state.status = 'draft';
      state.probes = 0;
    }
  }
  return misses;
}

/**
 * Give credit only when the union exercises the rule's full proposed omission.
 * @param {State} state - History for this rule
 * @param {Shadow['rules'][number]} r - Current rule and measurements
 * @param {string} job - Finished job
 * @param {{shadow:Shadow,checks:Checks,proposal:ReturnType<typeof selection>,complete:boolean,failed:boolean}} input - Job evidence
 */
function credit(state, r, job, { shadow, checks, proposal, complete, failed }) {
  const own = selection(
    { ...shadow, paths: r.paths, rules: [r] },
    new Set([r.digest]),
    checks
  );
  const evaluated =
    own.mode === 'selected' &&
    (own.leftOut.length > 0 || (r.omittedTests ?? 0) > 0) &&
    JSON.stringify(own.selected) === JSON.stringify(proposal.selected);
  if (evaluated && r.omittedTests !== undefined) {
    state.omittedTests = Math.max(state.omittedTests ?? 0, r.omittedTests);
    state.subset = r.files?.length;
  }
  if (evaluated && complete && state.lastJob !== job) {
    state.jobs++;
    state.failures += Number(failed);
    state.lastJob = job;
  }
}

/** @typedef {Deps & {getProject:(id:string,options:{idOnly:true,lock?:boolean})=>Promise<Project>}} RuleDeps */
/** @param {RuleDeps} deps - Store
 * @param {string} id - Project
 * @returns {ReturnType<typeof rulesFor>} Last observed target rules */
export async function checkRules(deps, id) {
  const project = await deps.getProject(id, { idOnly: true });
  return rulesFor(deps, project);
}
/** @param {RuleDeps} deps - Store
 * @param {string} id - Project
 * @param {Parameters<typeof decide>[2]} change - Confirmed decision
 * @param {(project:Project)=>Promise<void>} confirm - Confirm under lock */
export async function decideCheck(deps, id, change, confirm) {
  await deps.tx.run(async () => {
    const project = await deps.getProject(id, { idOnly: true, lock: true });
    await confirm(project);
    await decide(deps, project, change);
  });
}

/** @param {Shadow} shadow - Snapshot
 * @param {Record<string,State>} states - Evidence by digest
 * @param {Checks} checks - Effective settings
 * @returns {{actual:ReturnType<typeof selection>,proposal:ReturnType<typeof selection>}} Both views */
function selections(shadow, states, checks) {
  const trusted = new Set(),
    drafts = new Set();
  for (const r of shadow.rules) {
    const state = (states[r.digest] ??= empty());
    if (state.status !== 'retired') {
      drafts.add(r.digest);
    }
    if (view(r, state, checks).status === 'trusted') {
      trusted.add(r.digest);
    }
  }
  const actual = selection(shadow, trusted, checks);
  const proposal = selection(shadow, drafts, checks);
  return { actual, proposal };
}
export const operations = { checkRules, decideCheck };
