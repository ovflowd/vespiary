/** What the history of checks says for the plan of a change, and the plans
 * made so far. What came of them is read in `check-plan-verdicts.mjs`. The
 * records of a project are one value of the `kv` table, with a limit on their
 * number. */

import { DAY_MS } from '#core/constants.mjs';
import { sqlList } from '#store/sql.mjs';

import { endAlerts } from './alert-lifecycle.mjs';
import { perCommit, statsOf } from './check-labels.mjs';
import { localItem } from './check-results.mjs';
import { counted, KEPT_MS } from './check-runs.mjs';
import { deleteKey, getValue, setValue } from './kv.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Run } from './check-labels.mjs' */
/** @import { StepFacts } from './check-plan.mjs' */
/** @import { Step } from './check-steps.mjs' */
/** @import { Counted } from './check-runs.mjs' */
/** @import { ServiceDeps } from './types.d.ts' */
/** The repair of a left-out check that failed after landing, wanted `since`
 * then. Without `end` it is still to come or at work.
 * @typedef {{since?:number,job?:string,repair?:string,end?:'landed'|'told'|'off'}} Fix */
/** A left-out check of a plan. `items` are its ids in the history, `run` the
 * command that runs all of it, `on` the commit on which the queue's checks of
 * the landing ran it, `red` the commit it failed on and `redAt` when it did. A
 * `trial` was only tried: the check ran as before and nothing of it shows.
 * @typedef {{name:string,items:string[],run:string[],ci?:string,estimated:boolean,trial?:boolean,end?:'held'|'wrong'|'unknown',on?:string,red?:string,redAt?:number,fix?:Fix}} Recorded */
/** `job` is the check that runs afterwards what nothing ran, `done` once that
 * one was read, `told` once a person heard that it waits. `silent` names the
 * checks of which that run ended without a result.
 * @typedef {{entry:string,sha:string,at:number,branch:string,folder:string,left:Recorded[],landedAt?:number,job?:string,done?:boolean,told?:boolean,silent?:string[]}} PlanRecord */
/** @typedef {{item:string,folder:string,at:number,times:number}} Wrong */
/** `off` says that the queue stopped following plans of the list with that
 * mark, and since when earlier landings no longer count.
 * `fixes` are the repairs started of late, as jobs can be deleted.
 * @typedef {{list:PlanRecord[],wrong:Wrong[],off?:{mark:string,at:number},fixes?:{item:string,at:number}[]}} Plans */

const PLANS = 'checks.plans';
/** Plans kept of one project that landed or proved wrong, and, apart from
 * them, ones that have not landed: a rebuilt candidate never does, and must not
 * push out what was measured. The numbers are guesses. */
const PLANS_KEPT = 200;
const UNLANDED_KEPT = 100;
/** How long a check counts as wrongly left out, and after a second time. */
const WRONG_MS = 30 * DAY_MS;
export const AGAIN_MS = 90 * DAY_MS;
/** How long a later result may take before the check is not left out again. */
export const WAIT_MS = 3 * DAY_MS;

/** Landings looked back on, and the wrong choices among them that end the
 * following. */
const LOOKED_AT = 20;
const WRONG_MAX = 2;

/** @param {Pick<Step,'command'|'whole'>} step - Of the list
 * @returns {string[]} The ids its results can have */
export const itemsOf = ({ command, whole }) =>
  [command, whole].flatMap(argv => (argv ? [localItem(argv)] : []));

/** @param {ServiceDeps} deps - Database
 * @param {string} project - Project id
 * @returns {Promise<Plans>} Its records */
export async function plansOf(deps, project) {
  const stored = await getValue(deps, PLANS, project);
  return stored ?? { list: [], wrong: [] };
}

/** @template T
 * @param {ServiceDeps} deps - Database
 * @param {string} project - Project id
 * @param {(plans:Plans)=>T|Promise<T>} change - What to do with them
 * @returns {Promise<T>} What it returned */
export const edit = (deps, project, change) =>
  deps.tx.run(async () => {
    const stored = await getValue(deps, PLANS, project, { lock: true });
    const plans = stored ?? { list: [], wrong: [] };
    const before = JSON.stringify(plans);
    const result = await change(plans);
    if (JSON.stringify(plans) !== before) {
      await setValue(deps, { namespace: PLANS, key: project, value: plans });
    }
    return result;
  });

/** Only an owner on the dashboard has the plans tried again, so another write
 * of the list takes their stop along.
 * @param {ServiceDeps} deps - Inside the write
 * @param {string} project - Project id
 * @param {string[]} marks - Which list it had and which it has now
 * @returns {Promise<void>} */
export const moveStop = (deps, project, [from, to]) =>
  edit(deps, project, plans => {
    if (plans.off?.mark === from) {
      plans.off.mark = to;
    }
  });

/** @param {PlanRecord} record - A plan
 * @returns {boolean} Whether something is still to be learned from it */
export const isOpen = record => record.left.some(item => !item.end);

/** @param {PlanRecord} record - A plan
 * @returns {boolean} Whether the check that runs the rest was not read yet */
export const isUnread = record => Boolean(record.job) && !record.done;

/** @param {Recorded} item - A left-out check
 * @returns {boolean} Whether its repair is still to come or at work */
export const isFixing = ({ fix }) => Boolean(fix && !fix.end);

/** A wrong choice is kept beyond one that held, or the list of them and their
 * counts would empty in a busy project.
 * @param {PlanRecord} record - A plan
 * @returns {number} The higher, the sooner it goes when there is no room */
function spent(record) {
  if (
    isOpen(record) ||
    isUnread(record) ||
    record.left.some(item => isFixing(item))
  ) {
    return 0;
  }
  return record.left.some(item => item.end === 'wrong') ? 1 : 2;
}

/** @param {PlanRecord} record - A plan
 * @returns {boolean} Whether nothing was really left out */
const trialOnly = record => record.left.every(item => item.trial);

/** Trials have room of their own: they must not push out what was done.
 * @param {PlanRecord[]} list - Oldest first
 * @returns {Set<PlanRecord>} Those there is no room for */
const surplus = list =>
  new Set([
    ...surplusOf(list.filter(record => !trialOnly(record))),
    ...surplusOf(list.filter(trialOnly)),
  ]);

/** @param {PlanRecord[]} list - Oldest first
 * @returns {PlanRecord[]} Those there is no room for */
function surplusOf(list) {
  const unlanded = list.filter(
    record =>
      !record.landedAt && record.left.every(item => item.end !== 'wrong')
  );
  // Of the others, those with nothing more to tell go first.
  const told = list
    .filter(record => !unlanded.includes(record))
    .toSorted((a, b) => spent(b) - spent(a));
  return [
    ...unlanded.slice(0, -UNLANDED_KEPT),
    ...told.slice(0, Math.max(0, told.length - PLANS_KEPT)),
  ];
}

/** A plan of the same commit of the same work replaces the earlier one, but not
 * what already came of it: a retry must not forget a wrong choice.
 * @param {ServiceDeps} deps - Database
 * @param {string} project - Project id
 * @param {Omit<PlanRecord,'at'>} record - The new plan */
export async function notePlan(deps, project, record) {
  const at = deps.clock.now();
  await edit(deps, project, plans => {
    const same = /** @type {(old:PlanRecord)=>boolean} */ (
      old => old.entry === record.entry && old.sha === record.sha
    );
    // The write before a push names only what was really left out, so open
    // trials stay, unless it names their check itself.
    const known =
      plans.list
        .find(same)
        ?.left.filter(
          item =>
            item.end !== undefined ||
            (item.trial && record.left.every(one => one.name !== item.name))
        ) ?? [];
    const left = [
      ...known,
      ...record.left.filter(item => known.every(old => old.name !== item.name)),
    ];
    const list = plans.list.filter(
      old => !same(old) && old.at >= at - AGAIN_MS
    );
    list.push({ ...record, left, at });
    const drop = surplus(list);
    plans.list = list.filter(old => !drop.has(old));
  });
}

/** @param {ServiceDeps} deps - Database
 * @param {string} project - Project id
 * @param {string} branch - Where the queue lands
 * @param {{commits:string[],ran:Record<string,string[]>}} landing - What is on
 * it now, and for each step the commits of those that its checks ran on */
export async function planLanded(deps, project, branch, { commits, ran }) {
  await edit(deps, project, ({ list }) => {
    for (const record of list) {
      if (
        !record.landedAt &&
        record.branch === branch &&
        commits.includes(record.sha)
      ) {
        record.landedAt = deps.clock.now();
        for (const item of record.left) {
          // A command that picks its own tests ran nothing for certain.
          const on = ran[localItem(item.run)] ?? [];
          // A batch is checked on its last commit, which holds this one.
          item.on = on.includes(record.sha) ? record.sha : on[0];
        }
      }
    }
  });
}

/** A satellite's pass proves nothing, also once that node was removed and its
 * role with it.
 * @param {ServiceDeps} deps - Database
 * @returns {Promise<Set<string>>} Nodes whose pass counts, the empty one for
 * GitHub */
export async function trustedNodes({ store }) {
  const rows = await store.all("SELECT id FROM nodes WHERE role<>'satellite'");
  return new Set(['', ...rows.map(row => row.id)]);
}

/** @param {ServiceDeps} deps - Database
 * @param {string} project - Project id
 * @param {Pick<PlanRecord,'entry'|'sha'>} of - Which plan
 * @param {Pick<PlanRecord,'job'|'done'|'told'|'silent'>} change - The check that runs the rest, that it was read and what it left unsaid, or that its wait was told */
export async function planRan(deps, project, { entry, sha }, change) {
  await edit(deps, project, ({ list }) => {
    const record = list.find(one => one.entry === entry && one.sha === sha);
    Object.assign(record ?? {}, change);
  });
}

/** One run says one thing, however many records name it, as those of a batch
 * do. Also what was only shown counts.
 * @param {PlanRecord[]} list - All plans
 * @param {string[]} ids - Of one check in the history
 * @returns {{held:number,tried:number}} On how many of the commits that left it
 * out, and that have a result, it held */
export function countsOf(list, ids) {
  /** @type {Map<string,boolean>} */
  const wrong = new Map();
  for (const record of list) {
    for (const item of record.left) {
      const ended = item.end === 'held' || item.end === 'wrong';
      if (ended && item.items.some(id => ids.includes(id))) {
        const on = item.on ?? record.sha;
        wrong.set(on, wrong.get(on) || item.end === 'wrong');
      }
    }
  }
  const held = [...wrong.values()].filter(failed => !failed).length;
  return { held, tried: wrong.size };
}

/** @param {PlanRecord[]} list - All plans
 * @returns {{held:number,tried:number}} Of those that left something out and
 * have a result, how many were right. A trial left nothing out */
export function tallyOf(list) {
  let held = 0;
  let tried = 0;
  for (const { left } of list) {
    const own = left.filter(item => !item.trial);
    if (own.some(item => item.end === 'wrong')) {
      tried++;
    } else if (own.length && own.every(item => item.end === 'held')) {
      tried++;
      held++;
    }
  }
  return { held, tried };
}

/** A part of the code holds another one, or is it.
 * @param {string} a - Folder, empty for all
 * @param {string} b - Another one
 * @returns {boolean} Whether they overlap */
const overlaps = (a, b) =>
  !a || !b || `${a}/`.startsWith(`${b}/`) || `${b}/`.startsWith(`${a}/`);

/** Failed checks of one piece of work: of its jobs and of the queue's checks of
 * them.
 * @param {ServiceDeps} deps - Database
 * @param {string} project - Project id
 * @param {{entry:string,root:string}} work - The work
 * @returns {Promise<Set<string>>} Steps that failed in it */
async function failedIn({ store }, project, { entry, root }) {
  const jobs = await store.all('SELECT id FROM jobs WHERE review_root=?', [
    root,
  ]);
  const ids = [...new Set([entry, root, ...jobs.map(row => row.id)])];
  const rows = await store.all(
    `SELECT DISTINCT item FROM check_history WHERE project_id=? AND landed=0 AND test=''
    AND result='failed' AND job_id IN (
      SELECT id FROM jobs WHERE id IN ${sqlList(ids)} OR parent_id IN ${sqlList(ids)})`,
    [project, ...ids, ...ids]
  );
  return new Set(rows.map(row => row.item));
}

/** What only results before a landing tell: that a check stopped changes, or
 * that it hangs, which never counts as a failure.
 * @param {ServiceDeps} deps - Database
 * @param {string} project - Project id
 * @returns {Promise<Map<string,{stopped:number,unclearAt:number}>>} By step */
async function beforeLanding({ store, clock }, project) {
  const rows = await store.all(
    `SELECT item,result,MAX(at) AS at,COUNT(DISTINCT job_id) AS jobs FROM check_history
    WHERE project_id=? AND landed=0 AND test='' AND at>=? GROUP BY item,result`,
    [project, clock.now() - KEPT_MS]
  );
  const steps = new Map();
  for (const { item, result, at, jobs } of rows) {
    const step = steps.get(item) ?? { stopped: 0, unclearAt: 0 };
    if (result === 'failed') {
      step.stopped = Number(jobs);
    } else if (result === 'unclear') {
      step.unclearAt = Number(at);
    }
    steps.set(item, step);
  }
  return steps;
}

/** A check is red on a branch from a failure until it passed there again. Every
 * failure counts, also a satellite's, as it only means that more is checked.
 * @param {Run[]} runs - Of one check, on any branches
 * @param {(run:Run)=>boolean} proves - Whether a pass of it ends the red
 * @returns {boolean} Whether it is red on one of them */
const redIn = (runs, proves) =>
  [...Map.groupBy(runs, run => run.branch).values()].some(own => {
    const newest = /** @type {(of:(run:Run)=>boolean)=>number} */ (
      of => Math.max(0, ...own.filter(of).map(run => run.at))
    );
    const failedAt = newest(run => run.result === 'failed');
    const passedAt = newest(run => run.result === 'passed' && proves(run));
    return failedAt > 0 && failedAt >= passedAt;
  });

/** @param {string} name - Of a GitHub check
 * @param {string} ci - What a step calls it
 * @returns {boolean} Whether it is that one */
export const isCiName = (name, ci) => name === ci || name.endsWith(` / ${ci}`);

/** A step that is known to be red is never left out, or every change after the
 * one that broke it would land untested on a broken target.
 * @param {Counted[]} history - Counted runs of the project
 * @param {Step} step - One step
 * @param {{trusted:Set<string>,branch?:string}} on - Whose pass counts, and the
 * target, if only that one matters
 * @returns {boolean} Whether it is */
function isRed(history, step, { trusted, branch }) {
  const ids = new Set(itemsOf(step));
  const there = /** @type {(run:Run)=>boolean} */ (
    run => !branch || run.branch === branch
  );
  // Its own tool picks tests, so only a pass of the whole of it says enough.
  const whole = step.selects && step.whole && localItem(step.whole);
  const local = history
    .filter(entry => ids.has(entry.step.item))
    .flatMap(({ step: { item }, runs }) =>
      runs.filter(there).map(run => ({ ...run, item }))
    );
  const own = redIn(
    local,
    run =>
      trusted.has(run.node) &&
      (!whole || /** @type {Run & {item:string}} */ (run).item === whole)
  );
  const { ci } = step;
  return (
    own ||
    history.some(
      ({ step: { kind, name }, runs }) =>
        kind === 'github' &&
        Boolean(ci && isCiName(name, ci)) &&
        redIn(runs.filter(there), () => true)
    )
  );
}

/** @param {Step} step - One step
 * @param {Counted[]} own - Counted runs of its commands
 * @param {Set<string>} trusted - Nodes whose runs count
 * @returns {Run[]} Those that say something, newest first */
function tellingRuns(step, own, trusted) {
  // Of a command that picks its own tests, only a failure says something.
  const whole = step.selects && step.whole && localItem(step.whole);
  return own
    .flatMap(entry =>
      !whole || entry.step.item === whole
        ? entry.runs
        : entry.runs.filter(run => run.result === 'failed')
    )
    .filter(run => trusted.has(run.node))
    .toSorted((a, b) => b.at - a.at);
}

/** @typedef {Pick<StepFacts,'red'|'failedHere'|'wrongHere'|'runs'|'unclear'|'waiting'|'usualMs'|'failed'|'stopped'|'proof'>} HistoryFacts */

/** Only landed commits count, and only what a node that is known to be no
 * satellite saw: a satellite's word leaves nothing out.
 * @param {ServiceDeps} deps - Database
 * @param {string} project - Project id
 * @param {{steps:Step[],folder:string,work?:{entry:string,root:string},branch?:string}} change - The steps, the part of the code, whose work it is and where it is to land, if that is known
 * @returns {Promise<{facts:HistoryFacts[]}>} In the order of the steps */
export async function planFacts(
  deps,
  project,
  { steps, folder, work, branch }
) {
  const history = await counted(deps, project);
  const byItem = new Map(history.map(entry => [entry.step.item, entry]));
  const trusted = await trustedNodes(deps);
  const before = await beforeLanding(deps, project);
  /** @type {Set<string>} */
  let failed = new Set();
  if (work) {
    failed = await failedIn(deps, project, work);
  }
  const { list, wrong } = await plansOf(deps, project);
  const now = deps.clock.now();
  // No later result yet: for days, or because the run for it ended without one.
  const late = new Set(
    list.flatMap(one => {
      const old = one.landedAt && one.landedAt < now - WAIT_MS;
      return one.left
        .filter(item => !item.trial && !item.end)
        .filter(item => old || one.silent?.includes(item.name))
        .flatMap(item => item.items);
    })
  );
  const facts = steps.map(step => {
    const ids = itemsOf(step);
    const own = ids.flatMap(id => byItem.get(id) ?? []);
    const runs = tellingRuns(step, own, trusted);
    const stats = statsOf(runs);
    const passedAt = Math.max(
      0,
      ...perCommit(runs).flatMap(run =>
        run.result === 'passed' ? [run.at] : []
      )
    );
    const unclearAt = Math.max(
      0,
      ...own.flatMap(entry => entry.unclear.map(run => run.at)),
      ...ids.map(id => before.get(id)?.unclearAt ?? 0)
    );
    return {
      red: isRed(history, step, { trusted, branch }),
      failedHere: ids.some(id => failed.has(id)),
      wrongHere: wrong.some(
        one =>
          ids.includes(one.item) &&
          overlaps(one.folder, folder) &&
          now - one.at < (one.times > 1 ? AGAIN_MS : WRONG_MS)
      ),
      runs: stats.runs,
      failed: stats.failed,
      usualMs: stats.medianMs,
      unclear: unclearAt > passedAt,
      waiting: ids.some(id => late.has(id)),
      stopped: ids.reduce((sum, id) => sum + (before.get(id)?.stopped ?? 0), 0),
      proof: countsOf(list, ids),
    };
  });
  return { facts };
}

/** @param {PlanRecord} record - A plan
 * @returns {number} Checks of it that were wrongly left out */
const wrongIn = record =>
  record.left.filter(item => item.end === 'wrong' && !item.trial).length;

/** @param {PlanRecord} record - A plan
 * @returns {number} When it landed, or else was made */
const when = record => record.landedAt ?? record.at;

/** Whether the queue may still leave checks out. Two wrong choices in the last
 * twenty landings end that until the list of steps changes.
 * @param {ServiceDeps} deps - Database
 * @param {string} project - Project id
 * @param {string} mark - Which list of steps this is
 * @returns {Promise<{follow:boolean,now?:boolean}>} `now` if it just ended */
export async function followPlans(deps, project, mark) {
  return edit(deps, project, plans => {
    if (plans.off?.mark === mark) {
      return { follow: false };
    }
    const since = plans.off?.at ?? 0;
    const wrong = plans.list
      .filter(record => !trialOnly(record))
      .filter(record => record.landedAt || wrongIn(record))
      .filter(record => when(record) > since)
      .toSorted((a, b) => when(b) - when(a))
      .slice(0, LOOKED_AT)
      .reduce((sum, record) => sum + wrongIn(record), 0);
    if (wrong < WRONG_MAX) {
      return { follow: true };
    }
    plans.off = { mark, at: deps.clock.now() };
    return { follow: false, now: true };
  });
}

/** What plans learned in another repository says nothing about this one.
 * @param {ServiceDeps} deps - Transaction that changes the project
 * @param {string} project - Project id */
export async function forgetPlans(deps, project) {
  await deleteKey(deps, PLANS, project);
  await deleteKey(deps, 'checks.asked', project);
  await endAlerts(
    deps,
    { kind: 'checks.suggest', projectId: project },
    'The project got another repository'
  );
}
