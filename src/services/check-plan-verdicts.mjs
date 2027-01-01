/** What came of the plans: each left-out check held, or was wrongly left out,
 * or has no later result yet. */

import { sqlList } from '#store/sql.mjs';

import {
  AGAIN_MS,
  edit,
  isCiName,
  isOpen,
  isUnread,
  plansOf,
  trustedNodes,
  WAIT_MS,
} from './check-plan-records.mjs';
import { localItem } from './check-results.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { PlanRecord, Plans, Recorded } from './check-plan-records.mjs' */
/** @import { ServiceDeps } from './types.d.ts' */

/** A change that failed a left-out check before it landed is what a wrong plan
 * looks like. One query for all open plans, however many there are.
 * @param {ServiceDeps} deps - Database
 * @param {string} project - Project id
 * @param {PlanRecord[]} records - Not landed */
async function judgeStopped({ store }, project, records) {
  if (!records.length) {
    return;
  }
  const shas = records.map(record => record.sha);
  const rows = await store.all(
    `SELECT h.item,h.sha,j.metadata ->> 'blames' AS entry
    FROM check_history h JOIN jobs j ON j.id=h.job_id
    WHERE h.project_id=? AND h.sha IN ${sqlList(shas)} AND h.test='' AND h.landed=0
    AND h.result='failed'`,
    [project, ...shas]
  );
  const failed = new Set(
    rows.map(row => `${row.entry} ${row.sha} ${row.item}`)
  );
  for (const { entry, sha, left } of records) {
    for (const item of left) {
      if (item.items.some(id => failed.has(`${entry} ${sha} ${id}`))) {
        item.end ??= 'wrong';
      }
    }
  }
}

/** @param {ServiceDeps} deps - Database
 * @param {string} project - Project id
 * @param {string} branch - Where the queue lands
 * @param {PlanRecord[]} records - Landed
 * @returns {Promise<Row[]>} The results on the branch that can be about their
 * left-out checks, oldest first */
async function resultsOn({ store }, project, branch, records) {
  const items = [
    ...new Set(
      records.flatMap(record => record.left.flatMap(item => item.items))
    ),
  ];
  if (!items.length) {
    return [];
  }
  return store.all(
    `SELECT item,kind,name,sha,node,at,result FROM check_history
    WHERE project_id=? AND branch=? AND test='' AND landed=1 AND result<>'unclear'
    AND (item IN ${sqlList(items)} OR kind='github') ORDER BY at,sha`,
    [project, branch, ...items]
  );
}

/** One look through the results for each check, however many plans name it.
 * @param {Row[]} rows - Results on the branch, oldest first
 * @returns {(item:Recorded)=>Row[]} Those of one check, also from GitHub */
function resultsOf(rows) {
  const found = new Map();
  return ({ items, ci }) => {
    const key = JSON.stringify([items, ci]);
    let own = found.get(key);
    if (!own) {
      const ids = new Set(items);
      own = rows.filter(
        row =>
          ids.has(row.item) ||
          (row.kind === 'github' && ci && isCiName(row.name, ci))
      );
      found.set(key, own);
    }
    return own;
  };
}

/** Only a result on the commit the check ran on says that it held. A later one
 * can only be blamed on this landing, if nothing passed in between and nothing
 * of its own speaks or is still to come. A check that was red before the
 * landing says nothing about it.
 * @param {Row[]} own - Results on the branch about one left-out check
 * @param {{trusted:Set<string>,now:number}} known - Whose pass counts, and when
 * @param {PlanRecord} record - Landed
 * @param {Recorded} item - The check */
function judgeLanded(own, { trusted, now }, record, item) {
  const at = item.on ?? record.sha;
  const since = Number(record.landedAt);
  const all = localItem(item.run);
  // A command that picks its own tests can pass having run none of them.
  const complete = /** @type {(row:Row)=>boolean} */ (
    row => row.kind === 'github' || row.item === all
  );
  // A check that GitHub runs as well is only known to hold once it said so.
  const proves = /** @type {(row:Row)=>boolean} */ (
    row =>
      row.result !== 'failed' &&
      trusted.has(row.node) &&
      complete(row) &&
      (!item.ci || row.kind === 'github')
  );
  const mine = own.filter(row => row.sha === at);
  const failures = mine.filter(row => row.result === 'failed');
  // A repair is for a failure of a node that could lead, if there is one.
  let red = failures.find(row => trusted.has(row.node)) ?? failures[0];
  if (!red) {
    if (mine.some(proves)) {
      item.end = 'held';
      return;
    }
    // The run that is still to come tells who broke it.
    if (!item.on && !record.done) {
      return;
    }
    // Nor does a satellite's pass keep a later failure away from it.
    const passed = mine.some(row => trusted.has(row.node) && complete(row));
    const later = own.filter(row => row.sha !== at && Number(row.at) >= since);
    const next = later.find(
      row => proves(row) || (row.result === 'failed' && !passed)
    );
    if (next?.result !== 'failed') {
      // A later pass says nothing about this commit, only that there is
      // nothing left to blame on it.
      if (next && now - since > WAIT_MS) {
        item.end = 'unknown';
      }
      return;
    }
    // A satellite that saw it first keeps no repair away either.
    const pass = later.findIndex(proves);
    red =
      later
        .slice(0, pass === -1 ? later.length : pass)
        .find(row => row.result === 'failed' && trusted.has(row.node)) ?? next;
  }
  const before = own.findLast(row => row.sha !== at && Number(row.at) < since);
  if (before?.result === 'failed') {
    item.end = 'unknown';
  } else {
    item.end = 'wrong';
    item.red = red.sha;
    item.redAt = Number(red.at);
    wantRepair(item, trusted.has(red.node), now);
  }
}

/** A satellite's word only means that more is checked, never a job that
 * writes. GitHub repairs what it runs itself, and a trial left nothing out.
 * @param {Recorded} item - Wrongly left out, red after landing
 * @param {boolean} trusted - Whether a node that could lead saw it
 * @param {number} now - When */
function wantRepair(item, trusted, now) {
  if (!item.trial && !item.on && !item.ci && trusted) {
    item.fix = { since: now };
  }
}

/** @param {Plans} plans - Of the project
 * @param {Recorded} item - Just found to be wrongly left out
 * @param {{folder:string,at:number}} where - Which part of the code, and when */
function noteWrong(plans, { items: [item] }, { folder, at }) {
  const old = plans.wrong.find(
    one => one.item === item && one.folder === folder
  );
  plans.wrong = plans.wrong.filter(
    one => one !== old && one.at >= at - AGAIN_MS
  );
  plans.wrong.push({ item, folder, at, times: (old?.times ?? 0) + 1 });
}

/** @typedef {{entry:string,sha:string,names:string[],unseen:{name:string,red:string,fix:boolean}[]}} Wrong
 * A plan that now has a wrong choice, `unseen` of which the queue had not run */
/** @typedef {{wrong:Wrong[],run:PlanRecord[],read:PlanRecord[],late:PlanRecord[]}} Found */

/** Read what came of the open plans of a branch.
 * @param {ServiceDeps} deps - Database
 * @param {string} project - Project id
 * @param {string} branch - Where the queue lands
 * @param {Map<string,number>} [known] - Commits that the queue says it landed,
 * with when
 * @returns {Promise<Found>} Plans with a new wrong choice, landed ones whose
 * left-out checks nothing has run, those with a later check to read, and those
 * that have waited for days and were not told about */
export async function settlePlans(deps, project, branch, known = new Map()) {
  const due = /** @type {(record:PlanRecord)=>boolean} */ (
    record => record.branch === branch && (isOpen(record) || isUnread(record))
  );
  const stored = await plansOf(deps, project);
  if (!stored.list.some(due)) {
    return { wrong: [], run: [], read: [], late: [] };
  }
  const trusted = await trustedNodes(deps);
  return edit(deps, project, async plans => {
    /** @type {Found} */
    const found = { wrong: [], run: [], read: [], late: [] };
    const before = new Map(
      plans.list
        .filter(due)
        .map(record => [record, record.left.filter(item => !item.end)])
    );
    const pending = [...before.keys()];
    for (const record of pending) {
      record.landedAt ??= known.get(record.sha);
    }
    await judgeStopped(
      deps,
      project,
      pending.filter(record => !record.landedAt)
    );
    const landed = pending.filter(record => record.landedAt);
    const rows = await resultsOn(deps, project, branch, landed);
    const seen = { trusted, now: deps.clock.now(), own: resultsOf(rows) };
    for (const [record, open] of before) {
      settleOne(plans, { record, open }, seen, found);
    }
    return found;
  });
}

/** @param {Plans} plans - Of the project
 * @param {{record:PlanRecord,open:Recorded[]}} plan - One that is due, and its
 * checks without an end
 * @param {{trusted:Set<string>,now:number,own:(item:Recorded)=>Row[]}} known
 * Results on the branch
 * @param {Found} found - To add to */
function settleOne(plans, { record, open }, known, found) {
  if (record.landedAt) {
    for (const item of open) {
      judgeLanded(known.own(item), known, record, item);
    }
  }
  const failed = open.filter(item => item.end === 'wrong');
  for (const item of failed) {
    noteWrong(plans, item, { folder: record.folder, at: known.now });
  }
  // A trial left nothing out: nobody is told, and nothing is run for it.
  const real = failed.filter(item => !item.trial);
  if (real.length) {
    const unseen = record.landedAt ? real.filter(item => !item.on) : [];
    found.wrong.push({
      entry: record.entry,
      sha: record.sha,
      names: record.left
        .filter(item => item.end === 'wrong' && !item.trial)
        .map(item => item.name),
      unseen: unseen.map(({ name, red, fix }) => ({
        name,
        red: String(red),
        fix: Boolean(fix),
      })),
    });
  }
  const waits = open.filter(item => !item.end && !item.on && !item.trial);
  const days = known.now - Number(record.landedAt ?? known.now) > WAIT_MS;
  if (days && !record.done && !record.told && waits.length) {
    found.late.push({ ...record, left: waits });
  }
  if (isUnread(record)) {
    found.read.push(record);
  } else if (record.landedAt && !record.job && waits.length) {
    found.run.push({ ...record, left: waits });
  }
}

/** A run that hangs or loses its machine says nothing, and is not repeated.
 * @param {ServiceDeps} deps - Database
 * @param {string} project - Project id
 * @param {PlanRecord} record - Whose later run is over
 * @returns {Promise<string[]>} Left-out checks that only it was to run, and that
 * have no result on the landed commit */
export async function silentChecks({ store }, project, { sha, left }) {
  const due = left.filter(item => !item.on && !item.end && !item.trial);
  if (!due.length) {
    return [];
  }
  const asked = due.flatMap(item => item.items);
  const rows = await store.all(
    `SELECT DISTINCT item,result FROM check_history WHERE project_id=? AND sha=?
    AND test='' AND landed=1 AND result<>'unclear'
    AND item IN ${sqlList(asked)}`,
    [project, sha, ...asked]
  );
  return due.flatMap(({ name, items, run }) => {
    const all = localItem(run);
    // As in `judgeLanded`, only a failure or a run of all of it says something.
    const spoke = rows.some(row =>
      row.result === 'failed' ? items.includes(row.item) : row.item === all
    );
    return spoke ? [] : [name];
  });
}
