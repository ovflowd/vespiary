/** Which counted runs of a step are read, and which the cleanup deletes. */

import { DAY_MS, HOUR_MS } from '#core/constants.mjs';
import { num } from '#store/columns.mjs';

import { perCommit } from './check-labels.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Run } from './check-labels.mjs' */
/** @import { StepResult, TestResult } from './check-results.mjs' */
/** @import { ServiceDeps } from './types.d.ts' */

/** Commits of a step on each branch whose runs are kept and read. */
export const RUNS_KEPT = 24;
/** Runs of one commit that ended alike on the same node. More say nothing new. */
const REPEATS_KEPT = 3;
export const KEPT_MS = 90 * DAY_MS;

/**
 * From when on a page reads results: the full hour before what is kept, so the
 * question stays the same for an hour and the read cache can answer it.
 *
 * @param {number} now - The time
 * @returns {number} The oldest time to read
 */
export const keptSince = now => Math.floor((now - KEPT_MS) / HOUR_MS) * HOUR_MS;
/** What one cleanup pass deletes, give or take one step, and looks at. */
const PRUNE_ROWS = 10_000;
const PRUNE_STEPS = 200;

/** Without it SQLite takes a far wider index: every test of a project, or every
 * succeeded job. PostgreSQL picks the narrow one by its statistics.
 * @param {ServiceDeps['store']} store - Database
 * @param {'check_history_counted'|'check_history_stopped'|'jobs_parent'} index - One
 * the query can use: for a partial index, it has its condition word for word
 * @returns {string} What to put after the name of the table */
export const indexedBy = ({ driver }, index) =>
  driver === 'sqlite' ? ` INDEXED BY ${index}` : '';

/** The rows of the run of `p`, as `h`. SQLite reads the few `p` first and keeps
 * that order for a cross join. PostgreSQL chooses the way by the statistics.
 * After many rows were written or deleted, they can hold hardly a row of what is
 * asked for until the next ANALYZE: it then reads all rows of a project again for
 * every row, until the statement runs out of time. In a subquery of its own, only
 * the key is there to find them by.
 * @param {ServiceDeps['store']} store - Database
 * @returns {string} The join */
export const rowsOfRun = ({ driver }) => {
  const key = 'h.project_id=p.project_id AND h.item=p.item AND h.run=p.run';
  return driver === 'sqlite'
    ? `CROSS JOIN check_history h ON ${key}`
    : `CROSS JOIN LATERAL (SELECT * FROM check_history h WHERE ${key} OFFSET 0) h`;
};

/** Run a statement that deletes rows of `check_history` picked by a query of the
 * same table, on PostgreSQL by hash joins only, which read each side once. It
 * else can run that query again for every row, see `rowsOfRun`.
 * @template T
 * @param {ServiceDeps['store']} store - Database
 * @param {() => Promise<T>} statement - Sends it
 * @returns {Promise<T>} What it returned */
export async function byHashJoin(store, statement) {
  if (store.driver !== 'postgres') {
    const result = await statement();
    return result;
  }
  return store.tx(async () => {
    await store.exec(
      'SET LOCAL enable_nestloop=off; SET LOCAL enable_mergejoin=off'
    );
    const result = await statement();
    // The transaction can be a longer one of the caller.
    await store.exec(
      'SET LOCAL enable_nestloop TO DEFAULT; SET LOCAL enable_mergejoin TO DEFAULT'
    );
    return result;
  });
}

/** The counted runs of steps, each with its `place`: how many commits of the step
 * on the branch are newer, and with `again`: how many newer runs of the commit ended alike. Both
 * start at 1. A check that somebody repeats on one commit so takes the place of no
 * other commit, and of no other result. Unclear runs have places of their own, and
 * no branch takes those of another.
 * Reading and cleaning up go by the same places.
 * @param {ServiceDeps['store']} store - Database
 * @param {string} where - Which steps, and from when on
 * @returns {string} Query */
const placedRuns = (store, where) => {
  const index = indexedBy(store, 'check_history_counted');
  const lost = "CASE WHEN result='unclear' THEN 1 ELSE 0 END";
  return `SELECT project_id,item,run,at,lost,again,
    DENSE_RANK() OVER (PARTITION BY item,branch,lost ORDER BY latest DESC,sha) AS place
    FROM (SELECT project_id,item,run,at,branch,sha,${lost} AS lost,
      ROW_NUMBER() OVER (PARTITION BY item,branch,sha,node,event,result ORDER BY at DESC,run DESC) AS again,
      MAX(at) OVER (PARTITION BY item,${lost},branch,sha) AS latest
      FROM check_history${index} WHERE ${where} AND test='' AND landed=1
    ) numbered`;
};

/** @param {Row} row - Stored test
 * @returns {TestResult} It */
const toTest = row => ({
  test: row.test,
  name: row.name,
  folder: row.folder,
  result: row.result,
  durationMs: num(row.duration_ms),
});

/** Another kind only says where the names of the tests are from.
 * @param {string} kind - Of a stored step
 * @returns {StepResult['kind']} Of the step itself */
export const kindOf = kind => (kind === 'github' ? kind : 'local');

/** @param {Row} row - Stored step
 * @returns {Omit<Run,'result'>} One run of it */
const toRun = row => ({
  run: row.run,
  seen: row.kind === 'seen',
  jobId: row.job_id,
  node: row.node,
  sha: row.sha,
  branch: row.branch,
  event: row.event,
  at: Number(row.at),
  durationMs: num(row.duration_ms),
  failures: num(row.failures),
  tests: [],
});

/** @typedef {{step:Pick<StepResult,'item'|'kind'|'name'>,runs:Run[],unclear:Omit<Run,'result'>[]}} Counted
 * The counted runs of a step, newest first, with their notable tests, and those
 * between them that ended without a result, one for each commit */

/** @param {Pick<ServiceDeps,'store'|'clock'>} deps - Database
 * @param {string} project - Project id
 * @param {string} [item] - Only this step
 * @returns {Promise<Counted[]>} Each step with its runs on the last 24 commits of each branch */
export async function counted({ store, clock }, project, item) {
  const where = `project_id=? ${item ? 'AND item=?' : ''} AND at>=?`;
  // Few runs first, then their rows. SQLite keeps the order of a cross join.
  const rows = await store.all(
    `WITH placed AS (${placedRuns(store, where)})
    SELECT h.* FROM placed p ${rowsOfRun(store)}
    WHERE p.place<=${RUNS_KEPT} AND p.again<=${REPEATS_KEPT} AND h.landed=1
    ORDER BY p.item,p.lost,p.at DESC,p.run DESC,h.test`,
    [project, ...(item ? [item] : []), keptSince(clock.now())]
  );
  const steps = [];
  for (const own of Map.groupBy(rows, row => row.item).values()) {
    /** @type {Run[]} */
    const runs = [];
    /** @type {Map<string,Counted['unclear'][number]>} */
    const unclear = new Map();
    for (const row of own) {
      const commit = `${row.branch} ${row.sha}`;
      if (row.test) {
        runs.at(-1)?.tests.push(toTest(row));
      } else if (row.result !== 'unclear') {
        runs.push({ ...toRun(row), result: row.result });
      } else if (!unclear.has(commit)) {
        unclear.set(commit, toRun(row));
      }
    }
    const branches = Map.groupBy(runs, run => run.branch);
    // Older than the oldest run that is read of its branch, it is over.
    const oldest = new Map(
      Array.from(branches, ([branch, all]) => [
        branch,
        perCommit(all).length < RUNS_KEPT ? 0 : (all.at(-1)?.at ?? 0),
      ])
    );
    const [{ item: id, kind, name }] = own;
    steps.push({
      step: { item: id, kind: kindOf(kind), name },
      runs,
      unclear: [...unclear.values()].filter(
        run => run.at >= (oldest.get(run.branch) ?? 0)
      ),
    });
  }
  return steps;
}

/** Delete what is too old, and counted runs beyond those that are read. Each pass
 * does a part, the oldest and the longest lists first.
 * @param {ServiceDeps} deps - Database
 * @param {number} before - Time of the oldest result to keep
 * @returns {Promise<number>} Deleted rows */
export async function prune({ store }, before) {
  const part = await store.get(
    `SELECT at FROM check_history WHERE at<? ORDER BY at LIMIT 1 OFFSET ${PRUNE_ROWS}`,
    [before]
  );
  const old = await store.run('DELETE FROM check_history WHERE at<?', [
    part ? Math.min(Number(part.at) + 1, before) : before,
  ]);
  let { changes } = old;
  // Only steps that lose something, or those with many runs of a commit would
  // be looked at in every pass.
  const steps = await store.all(
    `SELECT project_id,item FROM (
      SELECT project_id,item,lost,SUM(runs) AS runs,MAX(runs) AS repeats,COUNT(DISTINCT sha) AS commits FROM (
        SELECT project_id,item,branch,sha,CASE WHEN result='unclear' THEN 1 ELSE 0 END AS lost,COUNT(*) AS runs
        FROM check_history WHERE test='' AND landed=1
        GROUP BY project_id,item,branch,sha,node,event,result
      ) alike GROUP BY project_id,item,branch,lost
    ) steps WHERE commits>${RUNS_KEPT} OR repeats>${REPEATS_KEPT}
    GROUP BY project_id,item ORDER BY SUM(runs) DESC,project_id,item LIMIT ${PRUNE_STEPS}`
  );
  for (const { project_id: project, item } of steps) {
    if (changes >= PRUNE_ROWS) {
      break;
    }
    const beyond = await byHashJoin(store, () =>
      store.run(
        `DELETE FROM check_history WHERE project_id=? AND item=? AND landed=1 AND run IN (
          SELECT run FROM (${placedRuns(store, 'project_id=? AND item=?')}) placed
          WHERE place>${RUNS_KEPT} OR again>${REPEATS_KEPT})`,
        [project, item, project, item]
      )
    );
    changes += beyond.changes;
  }
  return changes;
}
