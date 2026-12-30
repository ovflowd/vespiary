import { conflict } from '#core/errors.mjs';
import { isProofRun } from '#executor/integration-job.mjs';
import {
  placeOf,
  proofResultSchema,
  provesRule,
} from '#executor/rule-proof.mjs';

import { addMiss, declarations, empty, rulesFor } from './check-shadow.mjs';
import { toJob } from './job-model.mjs';
import { getValue, setValue } from './kv.mjs';

/** @import {Checks} from '#executor/check-selection.mjs' */
/** @import {ProofResult,Wanted} from '#executor/rule-proof.mjs' */
/** @import {Row} from '#store/types.d.ts' */
/** @import {LastProof,RuleDeps,State} from './check-shadow.mjs' */
/** @import {Project,QueueDeps} from './types.d.ts' */
/** @typedef {(project:Project,proof:{kind:string,checks:Checks,ruleProof:Wanted})=>Promise<string>} Enqueue */

const namespace = 'check.rules';

/** Places kept that do not count. The next job tries others first. */
const MAX_PLACES = 500;

/** Queue the proof of one rule, unless one is under way.
 * @param {RuleDeps} deps - Store
 * @param {string} id - Project
 * @param {string} digest - The rule that was reviewed
 * @param {{confirm:(project:Project)=>Promise<void>,enqueue:Enqueue}} options - Confirm under lock, then queue the job */
export async function probeCheck(deps, id, digest, { confirm, enqueue }) {
  await deps.tx.run(async () => {
    const project = await deps.getProject(id, { idOnly: true, lock: true });
    await confirm(project);
    const rules = await rulesFor(deps, project);
    const rule = rules.find(r => r.digest === digest);
    if (!rule) {
      throw conflict('Rule changed. Refresh the project.');
    }
    if (rule.status === 'retired' || rule.misses.length) {
      throw conflict('A retired rule or one with a miss needs a revision.');
    }
    if (rule.lastProof?.state === 'running') {
      throw conflict(`Job ${rule.lastProof.job} already proves this rule.`);
    }
    const { probes } = rule.missing;
    if (!probes) {
      throw conflict('This rule needs no more probes.');
    }
    const checks = await declarations(deps, project);
    const stored = await getValue(deps, namespace, project.id);
    /** @type {Record<string,State>} */
    const states = stored ?? {};
    const state = (states[digest] ??= empty());
    const { done, unnoticed } = state;
    const ruleProof = { digest, probes, done, unnoticed };
    const job = await enqueue(project, { kind: rule.kind, checks, ruleProof });
    state.lastProof = { job };
    await setValue(deps, { namespace, key: project.id, value: states });
  });
}

/** Credit the changes of a job, each place once.
 * @param {State} state - Evidence for the digest
 * @param {ProofResult} result - Validated report */
function creditChanges(state, result) {
  const { caught, unnoticed, unclear } = result;
  const done = new Set([...(state.done ?? []), ...caught.map(placeOf)]);
  const hidden = [...(state.unclear ?? []), ...unclear.map(placeOf)];
  state.done = [...done];
  state.probes = Math.max(state.probes, done.size);
  state.unclear = [...new Set(hidden).difference(done)].slice(-MAX_PLACES);
  // With no other line left, the next job tries these again.
  state.exhausted = result.state === 'short';
  const others = [...unnoticed, ...unclear].map(placeOf);
  const tried = new Set([...(state.unnoticed ?? []), ...others]);
  state.unnoticed = state.exhausted ? [] : [...tried].slice(-MAX_PLACES);
}

/** Store what a proof job found, under the same lease and project locks. It
 * counts only for the rule and settings it was asked for, and only from the
 * job that was queued last.
 * @param {QueueDeps} deps - Primary
 * @param {Row} row - Locked job
 * @param {unknown} input - Report of the node
 * @returns {Promise<LastProof|undefined>} What the job keeps of it */
export async function recordProof(deps, row, input) {
  const job = toJob(row);
  if (!input || !isProofRun(job)) {
    return;
  }
  const result = proofResultSchema.safeParse(input).data;
  if (!result) {
    return;
  }
  const key = row.project_id;
  const project = await deps.projects.get(key, { idOnly: true, lock: true });
  const { digest } = job.metadata.ruleProof;
  const checks = await declarations(deps, project);
  const rules = await rulesFor(deps, project);
  const rule = rules.find(r => r.digest === digest && r.status !== 'retired');
  const stored = await getValue(deps, namespace, key);
  /** @type {Record<string,State>} */
  const states = stored ?? {};
  const state = states[digest];
  if (
    !rule ||
    state?.lastProof?.job !== row.id ||
    !provesRule(result, rule, checks)
  ) {
    return;
  }
  const { missed, failed, late } = result;
  state.lastProof = {
    job: row.id,
    state: result.state,
    caught: result.caught.length,
    unnoticed: result.unnoticed.length,
    unclear: result.unclear.length,
    failed,
    late,
    missed,
  };
  if (result.state !== 'unclean') {
    creditChanges(state, result);
  }
  if (missed) {
    const miss = { rule: rule.kind, job: row.id };
    const at = `${missed.file}:${missed.line}`;
    for (const check of missed.checks) {
      await addMiss(deps, row, state, { ...miss, check, at });
    }
  }
  await setValue(deps, { namespace, key, value: states });
  return state.lastProof;
}
