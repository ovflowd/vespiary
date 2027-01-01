/** Which checks of a red one job answers for, and what a person is told where
 * there is none. */

import { fromJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import { trustedNodes } from './check-plan-records.mjs';
import { localItem } from './check-results.mjs';
import { ENDS_WITH_REPAIR, LIMITS } from './ci-repair-limits.mjs';
import { NOTHING_LEFT } from './ci-repair-steps.mjs';
import { ACTOR } from './ci-repair-work.mjs';

/** @import { PlanRecord, Plans, Recorded } from './check-plan-records.mjs' */
/** @import { Deps } from './ci-repair-steps.mjs' */
/** @import { Project } from './types.d.ts' */
/** @typedef {{record:PlanRecord,item:Recorded}} Broken A check to repair */
/** @typedef {'repaired'|'week'|'budget'|'start'|'waited'|'late'|'ended'|'still'} GivenUp */
/** @typedef {{project:Project,branch:string,plans:Plans,refused:boolean,isRed:(broken:Broken)=>Promise<boolean>,told:Map<string,Broken[]>}} Pass */

/** Why a person has to repair it. */
const WHY = {
  repaired: 'The landing that broke it was a repair, or its work was deleted.',
  week: `It was repaired ${LIMITS.week} times in a week.`,
  budget: 'The repairs of this project used up their jobs.',
  start: 'Vespiary could not start a job. Check the models and accounts.',
  waited: 'A repair waited three days for its turn.',
  late: 'Its repair did not start within three days.',
  ended: 'Its repair ended without landing.',
  still: 'Its repair landed, and it still fails.',
};

/** @param {Pass} pass - One look
 * @param {Broken} broken - A check
 * @param {GivenUp} why - What a person is told */
export function giveUp({ told }, broken, why) {
  broken.item.fix = { ...broken.item.fix, end: 'told' };
  told.set(why, [...(told.get(why) ?? []), broken]);
}

/** One alert for each reason.
 * @param {Deps} deps - Transaction
 * @param {Pass} pass - One look */
export async function tellAll({ tx }, { project, told }) {
  for (const [why, list] of told) {
    const names = [...new Set(list.map(({ item }) => item.name))].join(', ');
    const sha = String(list[0].item.red).slice(0, 12);
    await tx.append(
      'alert',
      { kind: 'project', id: project.id },
      {
        level: 'warn',
        kind: 'checks.left-out',
        projectId: project.id,
        alertTitle: 'Fix a failed check by hand',
        text: `${names} failed on ${sha} in ${project.name} and Vespiary does not repair it. ${WHY[/** @type {GivenUp} */ (why)]}`,
      }
    );
  }
}

/** Jobs of a repair that have not started, also its reviews.
 * @param {Deps} deps - Transaction
 * @param {string} project - Project id
 * @param {string} repair - Which one */
export async function takeBack({ store, queue }, project, repair) {
  const jobs = await store.all(
    `SELECT id FROM jobs WHERE project_id = ? AND state IN ('queued', 'parked')
     AND created_by IN ${sqlList(ENDS_WITH_REPAIR)} AND (metadata ->> 'ciRepair') = ?
     ORDER BY id`,
    [project, ...ENDS_WITH_REPAIR, repair]
  );
  for (const { id } of jobs) {
    await queue.cancel(id, { ...ACTOR, reason: NOTHING_LEFT });
  }
}

/** A repair that broke a check gets no further one, so that this ends.
 * @param {Deps} deps - Transaction
 * @param {PlanRecord} record - The blamed landing
 * @returns {Promise<boolean>} Whether it, or work carried with it, was one */
export async function wasRepair({ store }, { entry, sha }) {
  const landed = await store.all(
    `SELECT target, data FROM audit
     WHERE action IN ('merge.landed','merge.landed-equivalent')
       AND (target = ? OR (data ->> 'new') = ?)`,
    [entry, sha]
  );
  const ids = [
    entry,
    ...landed.flatMap(row => {
      const { batch = [], repairOf } = fromJson(row.data, {});
      return [row.target, ...batch, ...(repairOf ? [repairOf] : [])];
    }),
  ];
  const rows = await store.all(
    `SELECT id, metadata FROM jobs WHERE id IN ${sqlList(ids)}`,
    ids
  );
  // Of deleted work nobody can tell.
  return (
    !rows.some(row => row.id === entry) ||
    rows.some(row => {
      const { ciRepair, ciRepairWork } = fromJson(row.metadata, {});
      return Boolean(ciRepair || ciRepairWork);
    })
  );
}

/** @param {Deps} deps - Transaction
 * @param {Pass} pass - One look
 * @param {Recorded} a - A check that failed
 * @param {Recorded} b - The same check, failed on another commit
 * @returns {Promise<boolean>} Whether all of it passed in between */
async function passedBetween(deps, { project, branch }, a, b) {
  const trusted = await trustedNodes(deps);
  const nodes = [...trusted];
  const [from, to] = [Number(a.redAt), Number(b.redAt)].toSorted(
    (x, y) => x - y
  );
  const row = await deps.store.get(
    `SELECT 1 AS hit FROM check_history WHERE project_id = ? AND branch = ?
     AND item = ? AND test = '' AND landed = 1 AND result = 'passed'
     AND at > ? AND at < ? AND node IN ${sqlList(nodes)} LIMIT 1`,
    [project.id, branch, localItem(a.run), from, to, ...nodes]
  );
  return Boolean(row);
}

/** A blamed landing proved to be a repair after the job for its red was made.
 * While that job has not started it is taken back, and the other checks of it
 * wait again.
 * @param {Deps} deps - Transaction
 * @param {Pass} pass - One look
 * @param {{of:Recorded,all:Broken[]}} repair - The check of the job, and all
 * checks that have a repair */
async function withdraw(deps, pass, { of, all }) {
  const { job, repair } = of.fix ?? {};
  await takeBack(deps, pass.project.id, String(repair));
  const { item: name, red } = { item: of.items[0], red: of.red };
  for (const broken of all) {
    const { fix, items } = broken.item;
    if (fix?.job !== job || fix?.end) {
      continue;
    }
    if (items[0] === name && broken.item.red === red) {
      giveUp(pass, broken, 'repaired');
    } else {
      broken.item.fix = { since: fix?.since };
    }
  }
}

/** One job per check and red: several landings can be blamed for the same one.
 * @param {Deps} deps - Transaction
 * @param {Pass} pass - One look
 * @param {{list:Broken[],repaired:boolean}} group - Checks without a job that
 * have one name and red, and whether one of their landings was a repair
 * @returns {Promise<'joined'|'busy'|'free'>} `joined` if another one answered
 * for them, `busy` while a job is at work that cannot have seen this red */
export async function answer(deps, pass, { list, repaired }) {
  const [{ item }] = list;
  const all = pass.plans.list
    .filter(record => record.branch === pass.branch)
    .flatMap(record => record.left.map(other => ({ record, item: other })));
  const asked = new Set(list.map(broken => broken.item));
  const others = all
    .map(broken => broken.item)
    .filter(other => !asked.has(other) && other.items[0] === item.items[0]);
  /** @param {Recorded} twin - Whose answer they share
   * @returns {'joined'} Always */
  const join = twin => {
    for (const broken of list) {
      broken.item.fix = { ...twin.fix, since: broken.item.fix?.since };
    }
    return 'joined';
  };
  const told = others.find(
    other => other.fix?.end === 'told' && other.red === item.red
  );
  if (told) {
    return join(told);
  }
  const open = others.find(other => other.fix?.job && !other.fix.end);
  if (!open) {
    return 'free';
  }
  const job = await deps.store.get(
    'SELECT state, started_at FROM jobs WHERE id = ?',
    [String(open.fix?.job)]
  );
  const idle =
    job &&
    ['queued', 'parked'].includes(String(job.state)) &&
    job.started_at === null;
  if (idle && repaired) {
    await withdraw(deps, pass, { of: open, all });
    return 'free';
  }
  if (idle || open.red === item.red) {
    return join(open);
  }
  const passed = await passedBetween(deps, pass, open, item);
  return passed ? 'busy' : join(open);
}
