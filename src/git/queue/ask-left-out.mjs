/** The one question to a person whether a check that the trials never needed
 * is to be left out from now on, and its end. */

import { QUICK_MS } from '#services/check-plan.mjs';
import { localItem } from '#services/check-results.mjs';
import { stepsOf } from '#services/check-steps.mjs';
import {
  ASKED,
  noteAsked,
  personLands,
  provenBy,
  shownName,
  untried,
} from '#services/check-trials.mjs';

import { policyFor } from './policy.mjs';

/** @import { PlanRecord, Plans } from '#services/check-plan-records.mjs' */
/** @import { Step } from '#services/check-steps.mjs' */
/** @import { Asked } from '#services/check-trials.mjs' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

const KIND = 'checks.suggest';

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {{id:string,name:string,ms:number,held:number}} check - Proven */
async function ask({ services }, p, { id, name, ms, held }) {
  await noteAsked(services, p.id, id, { ms, away: false });
  const short = shownName(name, 60);
  await services.eventsLog.append('alert', {
    subject: { kind: 'project', id: p.id },
    data: {
      level: 'warn',
      kind: KIND,
      projectId: p.id,
      check: id,
      cta: 'Answer',
      page: `/projects?checks=${encodeURIComponent(p.id)}`,
      alertTitle: `Can ${short} be skipped?`,
      text: `${shownName(name, 200)} takes about ${Math.round(ms / QUICK_MS)} min. In ${held} of ${held} changes of ${p.name} where the reviewer would have skipped it, it passed. Answer under What is checked.`,
    },
  });
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {string} id - Of the check
 * @param {{reason:string,change:Asked[string]}} ending - Why its notice ends,
 * and what to note */
async function end({ services }, p, id, { reason, change }) {
  await services.eventsLog.endAlerts(
    { kind: KIND, projectId: p.id, check: id },
    reason
  );
  await noteAsked(services, p.id, id, change);
}

/** Ends the notice of a question that no longer stands, or asks one that is
 * due. It is asked again only after it could not be put for a while.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {{id:string,steps:Step[],own:Asked[string]|undefined,why:string|undefined,held:number|undefined}} check
 * One check, with why its question cannot be put now */
async function followUp(ctx, p, { id, steps, own, why, held }) {
  const open = own && !own.away;
  if (why || !held) {
    if (open) {
      const change = why ? { away: true } : { over: true };
      const reason = why ?? 'It is no longer proven';
      await end(ctx, p, id, { reason, change });
    }
    return;
  }
  const step = steps.find(one => localItem(one.command) === id);
  if (open || !step) {
    return;
  }
  let ms = own?.ms;
  if (ms === undefined) {
    const about = { steps, folder: '' };
    const { facts } = await ctx.services.checkHistory.planFacts(p.id, about);
    ms = Number(facts[steps.indexOf(step)].usualMs);
  }
  if (ms >= QUICK_MS) {
    await ask(ctx, p, { id, name: step.name, ms, held });
  }
}

/** @param {{found:boolean,queued:boolean,unchosen:boolean,lands:boolean}} check
 * What is so for one check
 * @returns {string|undefined} Why nobody can be asked about it now */
function barred({ found, queued, unchosen, lands }) {
  if (!found) {
    return 'The check is gone';
  }
  if (!queued) {
    return 'The merge queue is off';
  }
  if (!unchosen) {
    return 'Somebody chose when this check runs';
  }
  return lands ? undefined : 'No person approves landings here';
}

/** @param {{steps:Step[],project:Project,records:PlanRecord[],stored:Asked|undefined}} about
 * The checks of a project and what is known
 * @returns {{id:string,own:Asked[string]|undefined,found:boolean,unchosen:boolean,held:number|undefined}[]}
 * Those with a question that is not closed, or with one due */
function pending({ steps, project, records, stored }) {
  const { list, names } = untried(steps, project);
  const now = steps.map(step => localItem(step.command));
  const ids = new Set([...now, ...Object.keys(stored ?? {})]);
  return [...ids].flatMap(id => {
    const own = stored?.[id];
    const i = now.indexOf(id);
    const unchosen = i >= 0 && names.has(list[i].name);
    const held = unchosen ? provenBy(records, id) : undefined;
    const closed = own?.no || own?.over || !(own || held);
    return closed ? [] : [{ id, own, found: i >= 0, unchosen, held }];
  });
}

/** Asks about each check that is proven by now, and ends a question that no
 * longer stands.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project */
export async function askToLeaveOut(ctx, p) {
  const { kv } = ctx.services;
  const plans = /** @type {Plans|undefined} */ (
    await kv.get('checks.plans', p.id)
  );
  const records = plans?.list ?? [];
  const stored = /** @type {Asked|undefined} */ (await kv.get(ASKED, p.id));
  const tried = records.some(record => record.left.some(item => item.trial));
  if (!tried && !stored) {
    return;
  }
  const policy = await policyFor(ctx, p);
  const { steps } = stepsOf(policy, p);
  const checks = pending({ steps, project: p, records, stored });
  if (!checks.length) {
    return;
  }
  const queued =
    policy.enabled && p.sourceKind === 'git' && Boolean(p.pushBranches);
  // Only now: it looks at every queue.
  const may = await personLands(ctx.services, p, policy);
  for (const { id, own, found, unchosen, held } of checks) {
    const why = barred({ found, queued, unchosen, lands: may });
    await followUp(ctx, p, { id, steps, own, why, held });
  }
}
