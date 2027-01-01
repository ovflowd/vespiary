/** Flaky and slow tests that landed work showed, as follow-ups that the daily
 * clean-up repairs. A record is about one test. The numbers of landed runs
 * decide what becomes of it, never the word of a job. Names of tests are data of
 * the project. */

import { hash } from 'node:crypto';

import { DAY_MS } from '#core/constants.mjs';
import { isVespiaryError } from '#core/errors.mjs';
import { onOneLine, truncate, withoutMarks } from '#core/text.mjs';
import { digest } from '#git/queue/policy.mjs';
import { fromJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';
import { qualifiedBranchName } from '#web/lib/queue-address.mjs';

import { flakesOf } from '../check-flakes.mjs';
import { perCommit } from '../check-labels.mjs';
import { testsOf } from '../check-overview.mjs';
import { counted, KEPT_MS } from '../check-runs.mjs';
import { otherRelease } from '../ci-repair-limits.mjs';
import { WORK_TRIES } from '../constants.mjs';
import { getValue, setValue } from '../kv.mjs';
import { lockProjects } from '../queue/rows.mjs';
import { KEEPER, LEARNED, REOPENED } from './followup-rules.mjs';
import { tellStuck } from './followup-stuck.mjs';

/** @import { Row, SqlValue } from '#store/types.d.ts' */
/** @import { Remembered } from '../check-flakes.mjs' */
/** @import { ShownTest } from '../check-overview.mjs' */
/** @import { Counted } from '../check-runs.mjs' */
/** @import { Actor, Project, ProjectsService, ServiceDeps } from '../types.d.ts' */
/** @import { Followup } from './followups.mjs' */
/** @typedef {'flaky'|'slow'} Kind */
/** @typedef {{kind:Kind,step:Counted['step'],test:ShownTest,head:string}} Sign What the runs say about one test */
/** @typedef {{branch:string,trusted:Set<string>,now:number}} View Whose runs count */

/** Tests one job repairs. */
export const TESTS_AT_A_TIME = 5;
/** Records of one kind that wait or are worked on in a project. */
const OPEN_MAX = 10;
/** Jobs for tests that start by themselves in 30 days. */
const TEST_JOBS = 4;
const TEST_JOBS_MS = 30 * DAY_MS;
/** A flake before this many commits may be one that somebody repaired since. */
const FLAKY_SINCE = 10;
const NAME_SHOWN = 160;
const LOOKED = 'followups.tests-looked';
const JOBS = 'followups.test-jobs';
const KINDS = /** @type {const} */ (['flaky', 'slow']);

/** @param {ServiceDeps} deps - Job times
 * @param {string} project - Project id
 * @returns {Promise<number[]>} When jobs for tests started by themselves lately */
async function testJobs(deps, project) {
  const times = await getValue(deps, JOBS, project);
  const since = deps.clock.now() - TEST_JOBS_MS;
  return (times ?? []).filter((/** @type {number} */ at) => at > since);
}

/** @param {Followup} item - Record
 * @returns {Kind|''} What kind of test it is about, empty for all else */
export const testKind = item =>
  item.rule === LEARNED ? learnedOf(item).kind : '';

/** @param {Followup} item - Record about a test
 * @returns {{kind:Kind,branch:string,name:string}} What the finding says of it
 * beside */
export const learnedOf = item =>
  /** @type {{learned:{kind:Kind,branch:string,name:string}}} */ (
    /** @type {unknown} */ (item.finding)
  ).learned;

/** A person approves each landing of a repair of tests. What the daemon queues
 * goes after the work of people.
 * @param {Followup[]} items - Follow-ups for one job
 * @param {Actor} actor - Who queues it
 * @returns {{priority?:number,metadata:{testRepair:true,repairedTests:string[]}}|undefined}
 * How such a job is queued */
export function repairJob(items, { by }) {
  const tests = items.filter(testKind).map(item => learnedOf(item).name);
  if (tests.length) {
    return {
      metadata: { testRepair: true, repairedTests: tests },
      ...(by === KEEPER && { priority: -1 }),
    };
  }
}

/** Count a job for tests that started by itself. The count is kept apart from
 * the jobs, which somebody can delete.
 * @param {ServiceDeps} deps - Transaction
 * @param {Followup[]} items - Follow-ups for one job
 * @param {Actor} actor - Who queues it */
export async function countTestJob(deps, items, { by }) {
  if (by !== KEEPER || !items.some(testKind)) {
    return;
  }
  const [{ projectId: project }] = items;
  const times = await testJobs(deps, project);
  await setValue(deps, {
    namespace: JOBS,
    key: project,
    value: [...times, deps.clock.now()],
  });
}

/** Serious follow-ups go first, and no more than four jobs for tests start by
 * themselves in 30 days. While a member of another release may lead, which
 * would land such a job without asking, nobody's clean-up takes one.
 * @param {ServiceDeps} deps - Transaction
 * @param {string} project - Project id
 * @param {Followup[]} items - What a clean-up could take
 * @param {Actor} actor - Who queues it
 * @returns {Promise<Followup[]>} What it may take */
export async function allowedTests(deps, project, items, { by }) {
  const rest = items.filter(item => item.rule !== LEARNED);
  if (rest.some(item => ['critical', 'high'].includes(item.finding.severity))) {
    return rest;
  }
  if (rest.length === items.length) {
    return items;
  }
  const older = await otherRelease(deps);
  if (by !== KEEPER) {
    // With nothing else to take, the claim says why the tests wait.
    return older && rest.length ? rest : items;
  }
  const used = await testJobs(deps, project);
  return older || used.length >= TEST_JOBS ? rest : items;
}

/** Held back tests are no attempt at a clean-up: an ordinary case filed next
 * must not wait a day for them. Every other failure does wait.
 * @param {ServiceDeps} deps - Log
 * @param {unknown} err - Why the daily clean-up did not start
 * @param {{projectId:string,postpone:(projectId:string)=>Promise<void>}} at - Where, and how to wait */
export async function notStarted(deps, err, { projectId, postpone }) {
  if (!isVespiaryError(err)) {
    throw err;
  }
  const details = /** @type {{heldBack?:boolean}|undefined} */ (err.details);
  if (!details?.heldBack) {
    deps.log.warn({ err, projectId }, 'Could not queue a clean-up job');
    await postpone(projectId);
  }
}

/** A satellite can invent results, so only what a member of the cluster saw
 * counts. Rows of a removed node no longer do.
 * @param {Counted} counted - A step and its runs
 * @param {Remembered[]} flakes - What is remembered of its tests
 * @param {View & {since:number}} view - What counts, and from when on
 * @returns {Sign[]} Its flaky and slow tests */
function signsOf({ step, runs }, flakes, { branch, trusted, now, since }) {
  /** @param {{branch:string,node:string,at:number}} item - Run or flake
   * @returns {boolean} Whether it counts */
  const counts = item =>
    item.branch === branch && trusted.has(item.node) && item.at > since;
  const own = runs.filter(counts);
  const old = perCommit(own)[FLAKY_SINCE]?.at ?? 0;
  // All of them: one left out here would count as no longer seen.
  return testsOf(own, now, flakes.filter(counts), Infinity).flatMap(test =>
    KINDS.filter(
      kind =>
        test.labels.includes(kind) &&
        (kind === 'slow' || Number(test.flakedAt) > old)
    ).map(kind => ({ kind, step, test, head: String(own[0]?.sha ?? 'HEAD') }))
  );
}

/** A name is rendered as Markdown on a page and sent to chats.
 * @param {string} text - From the project
 * @returns {string} It, as data */
const quoted = text =>
  JSON.stringify(truncate(withoutMarks(onOneLine(text)), NAME_SHOWN));

/** @param {string} id - Record
 * @param {Sign} sign - What the runs say
 * @param {string} branch - Where
 * @returns {Record<string,SqlValue>} Columns the newest numbers set */
function described(id, { kind, step, test, head }, branch) {
  const where = test.folder ? ` in ${quoted(test.folder)}` : '';
  const what =
    kind === 'flaky'
      ? `passed and failed on the same code, on ${test.flaky} commits`
      : `took up to ${Math.round(Number(test.longestMs) / 1000)} seconds`;
  return {
    head,
    finding: JSON.stringify({
      id,
      class: 'other',
      severity: 'medium',
      origin: 'out-of-scope',
      reachable: 'ordinary single-user flow',
      blocking: false,
      reproduction: null,
      location: {
        file: `tests on ${withoutMarks(branch)}`,
        symbol: `${kind} ${id.slice(0, 8)}`,
        component: 'tests',
        line: 1,
      },
      suggestion: `${kind === 'flaky' ? 'Flaky' : 'Slow'} test ${quoted(test.name)}${where}: it ${what} of ${withoutMarks(branch)}. Check: ${quoted(step.name)}.`,
      learned: {
        kind,
        item: step.item,
        test: test.id,
        branch,
        name: test.name,
      },
    }),
  };
}

/** @param {ServiceDeps} deps - Transaction
 * @param {string} id - Record
 * @param {Record<string,SqlValue>} change - Columns */
async function update({ store }, id, change) {
  const names = Object.keys(change);
  await store.run(
    `UPDATE review_followups SET ${names.map(name => `${name}=?`).join(',')} WHERE id=?`,
    [...Object.values(change), id]
  );
}

/** Close a record whose test shows nothing any more, and open one again that
 * shows it after it was repaired. What a person dismissed stays so, and what a
 * job has is left to the follow-up upkeep.
 * @param {ServiceDeps} deps - Transaction
 * @param {Row} row - Record
 * @param {(since:number)=>Sign|undefined} signSince - Its sign in later runs
 * @param {string} branch - Where
 * @returns {Promise<Row|undefined>} The record, if it just needs a person */
async function judge(deps, row, signSince, branch) {
  const closed = row.dismissed_at !== null;
  const theirs = closed && row.dismissed_by !== KEEPER;
  const taken = !closed && row.job_id !== null;
  if (theirs || taken || row.issue_url !== null) {
    return;
  }
  const since = Number(row.dismissed_at ?? 0);
  const sign = signSince(since);
  if (!sign) {
    if (!closed) {
      await update(deps, String(row.id), {
        dismissed_at: deps.clock.now(),
        dismissed_by: KEEPER,
        dismissal_reason: 'No longer seen',
      });
    }
    return;
  }
  // Quiet for as long as runs are kept: the earlier tries say nothing about it.
  const forgotten = closed && deps.clock.now() - since > KEPT_MS;
  const tries = forgotten ? 0 : Number(row.tries);
  const change = {
    ...described(String(row.id), sign, branch),
    ...(closed && { ...REOPENED, seen_at: deps.clock.now(), tries }),
  };
  await update(deps, String(row.id), change);
  // Only what a repair closed still has its job. A test that was merely quiet
  // for a while was told of already.
  return closed && row.job_id !== null && tries >= WORK_TRIES
    ? { ...row, ...change }
    : undefined;
}

/** @param {Pick<Project,'defaultBranch'>} project - Project
 * @param {Counted[]} steps - Its steps
 * @param {Set<string>} trusted - Nodes whose results count
 * @returns {string} Its default branch, or where it has none the one with the
 * most runs */
function branchOf({ defaultBranch }, steps, trusted) {
  if (defaultBranch) {
    return qualifiedBranchName(defaultBranch);
  }
  const runs = steps.flatMap(step =>
    step.runs.filter(run => trusted.has(run.node))
  );
  const [most] = Array.from(Map.groupBy(runs, run => run.branch)).toSorted(
    (a, b) => b[1].length - a[1].length
  );
  return most?.[0] ?? '';
}

/** @param {Counted[]} steps - Steps of a project
 * @param {Map<string,Remembered[]>} flakes - What is remembered of their tests
 * @param {View&{project:string,source:string}} view - What counts
 * @returns {(which:Counted[],since:number)=>Map<string,Sign>} The signs of steps
 * from a time on, by the record each belongs to */
const signsBy = (steps, flakes, view) => (which, since) =>
  new Map(
    which.flatMap(own =>
      signsOf(own, flakes.get(own.step.item) ?? [], { ...view, since }).map(
        sign => {
          const { kind, step, test } = sign;
          const { project, source } = view;
          const key = [project, LEARNED, source, kind, step.item, test.id];
          return /** @type {const} */ ([
            hash('sha256', JSON.stringify(key)),
            sign,
          ]);
        }
      )
    )
  );

/** Add records for tests that have none, as far as there is room.
 * @param {ServiceDeps} deps - Transaction
 * @param {Map<string,Sign>} signs - By record, the worst first
 * @param {Row[]} rows - Records there are
 * @param {{project:string,source:string,branch:string}} where - Of the project */
async function add({ store, clock }, signs, rows, { project, source, branch }) {
  const known = new Set(rows.map(row => String(row.id)));
  // An exported one is its issue's business, and nothing would ever close it.
  const open = Map.groupBy(
    rows.filter(row => row.dismissed_at === null && row.issue_url === null),
    row => fromJson(row.finding, {}).learned.kind
  );
  const room = {
    flaky: OPEN_MAX - (open.get('flaky')?.length ?? 0),
    slow: OPEN_MAX - (open.get('slow')?.length ?? 0),
  };
  const now = clock.now();
  for (const [id, sign] of signs) {
    if (known.has(id) || room[sign.kind] <= 0) {
      continue;
    }
    room[sign.kind]--;
    const record = {
      id,
      project_id: project,
      fingerprint: id,
      work_id: '',
      review_id: '',
      source_digest: source,
      reason: LEARNED,
      private_context: 0,
      works: '',
      created_at: now,
      seen_at: now,
      checked_at: now,
      ...described(id, sign, branch),
    };
    await store.run(
      // A review that took the record over must not stop the look.
      `INSERT INTO review_followups (${Object.keys(record).join(', ')}) VALUES ${sqlList(Object.keys(record))} ON CONFLICT DO NOTHING`,
      Object.values(record)
    );
  }
}

/** @param {ServiceDeps} deps - Transaction
 * @param {Pick<Project,'id'|'source'|'defaultBranch'>} project - Project
 * @param {Set<string>} trusted - Nodes whose results count */
async function look(deps, project, trusted) {
  const now = deps.clock.now();
  const rows = await deps.store.all(
    'SELECT * FROM review_followups WHERE project_id=? AND reason=? AND duplicate=0',
    [project.id, LEARNED]
  );
  const steps = await counted(deps, project.id);
  const branch = branchOf(project, steps, trusted);
  const where = { project: project.id, source: digest(project.source), branch };
  const flakes = await flakesOf(
    deps,
    project.id,
    steps.map(({ step }) => step.item),
    now - KEPT_MS
  );
  const signs = signsBy(steps, flakes, { ...where, trusted, now });
  const current = signs(steps, 0);
  const stuck = [];
  for (const row of rows) {
    const id = String(row.id);
    const { item } = fromJson(row.finding, {}).learned;
    const own = steps.filter(({ step }) => step.item === item);
    const again = await judge(
      deps,
      row,
      since => (since ? signs(own, since) : current).get(id),
      branch
    );
    if (again) {
      stuck.push({ row: again, reported: '' });
    }
  }
  await add(deps, current, rows, where);
  await tellStuck(deps, stuck);
  if (rows.length || current.size) {
    const data = { kind: 'job', id: '' };
    await deps.tx.append('job.updated', data, { projectId: project.id });
  }
}

/** @param {ServiceDeps} deps - Times
 * @param {string} project - Project id
 * @returns {Promise<boolean>} Whether its tests were not looked at for a day */
async function due(deps, project) {
  const last = await getValue(deps, LOOKED, project);
  return deps.clock.now() - Number(last ?? 0) >= DAY_MS;
}

/** Once a day for each project, note which tests are flaky or slow on one
 * branch.
 * @param {ServiceDeps & {projects:ProjectsService}} deps - Services */
export async function learnTests(deps) {
  const older = await otherRelease(deps);
  if (older) {
    return;
  }
  const members = await deps.store.all(
    "SELECT id FROM nodes WHERE role<>'satellite'"
  );
  const trusted = new Set(members.map(node => String(node.id)));
  const projects = await deps.projects.list();
  for (const project of projects) {
    // Read before the lock too, as this runs every half minute.
    const early = await due(deps, project.id);
    if (!early) {
      continue;
    }
    await deps.tx.run(async () => {
      // The second of two leaders waits here and then sees the time.
      await lockProjects(deps, [project.id]);
      const still = await due(deps, project.id);
      if (still) {
        const value = deps.clock.now();
        await setValue(deps, { namespace: LOOKED, key: project.id, value });
        await look(deps, project, trusted);
      }
    });
  }
}

/** What the upkeep decided about a record a job had. A landed repair counts as
 * a try, and only later runs can say that it did not help.
 * @param {Row} row - Record
 * @param {Record<string,SqlValue>} change - Decision
 * @returns {Record<string,SqlValue>} Columns to update */
export const watched = (row, change) =>
  change.dismissed_at
    ? {
        ...change,
        tries: Number(row.tries) + 1,
        dismissal_reason: `Vespiary watches the next runs. ${change.dismissal_reason}`,
      }
    : change;
