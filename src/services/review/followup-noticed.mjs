/** Bugs noticed outside a review, filed like a reviewer's findings. */

import { posix } from 'node:path';

import { conflict, forbidden, invalid } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { digest } from '#git/queue/policy.mjs';
import { finding } from '#src/review/contract.mjs';
import { fromJson, toJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import { readsPersonal, report } from './followup-filing.mjs';
import { matchingReport } from './followup-match.mjs';
import { filedRules, KEEPER } from './followup-rules.mjs';

/** @import {Job,Project,ServiceDeps} from '../types.d.ts' */
/** @import {Row} from '#store/types.d.ts' */
/** @import {Finding} from '#src/review/contract.mjs' */
/** @import {Followup} from './followups.mjs' */
/** @typedef {{file:string,symbol:string,line:number,class:string,severity:string,problem:string,reproduction?:string}} Bug */
/** @typedef {{project:Project,job:Job|null,bug:Bug,rule:string,asker?:string}} Filing Where it is, the job that noticed it, how far it may be acted on, and who reported it */
/** @typedef {{id:string,filed:boolean,rule:string,jobId:string|null,state:'open'|'queued'|'exported'|'dismissed'}} Filed */

/** A job that finds more says so in its report. */
const PER_JOB = 10;

/** @param {Bug} bug - What was noticed
 * @returns {Finding} The same as a reviewer would report it */
function findingOf(bug) {
  const { file, symbol, line, problem, reproduction } = bug;
  const parsed = finding.safeParse({
    class: bug.class,
    severity: bug.severity,
    origin: 'out-of-scope',
    reachable: 'ordinary single-user flow',
    blocking: false,
    reproduction: reproduction ? scrubText(reproduction, 2000) : null,
    location: { file, symbol, line, component: posix.dirname(file) },
    suggestion: scrubText(problem, 2000),
  });
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    throw invalid(`Invalid ${issue.path.join('.')} (${issue.code})`);
  }
  return parsed.data;
}

/** @param {Row} row - Record
 * @returns {Filed['state']} What became of it */
function stateOf(row) {
  if (row.dismissed_at !== null) {
    return 'dismissed';
  }
  if (row.issue_url !== null || row.export_started_at !== null) {
    return 'exported';
  }
  return row.job_id === null ? 'open' : 'queued';
}

/** A later report may raise how far a reported bug can be acted on, never
 * lower it, and never touches what a review filed.
 * @param {Row} row - Record
 * @param {string} rule - New report's rule
 * @returns {boolean} Whether the new report takes the record over */
const trustsMore = (row, rule) =>
  stateOf(row) === 'open' &&
  filedRules.includes(String(row.reason)) &&
  filedRules.indexOf(rule) > filedRules.indexOf(String(row.reason));

/** @param {ServiceDeps} deps - Transaction
 * @param {Job} job - Reporting job */
async function assertMayFileMore({ store }, job) {
  const row = await store.get(
    `SELECT COUNT(*) AS total FROM review_followups WHERE work_id=? AND reason IN ${sqlList(filedRules)}`,
    [job.id, ...filedRules]
  );
  if (Number(row?.total) >= PER_JOB) {
    throw conflict(
      `This job filed ${PER_JOB} bugs already. Put the rest in your report.`
    );
  }
}

/** @param {Row} row - Record
 * @param {boolean} filed - Whether this report wrote it
 * @returns {Filed} What the caller is told */
const filedOf = (row, filed) => ({
  id: String(row.id),
  filed,
  rule: String(row.reason),
  jobId: row.job_id ? String(row.job_id) : null,
  state: stateOf(row),
});

/** @param {ServiceDeps} deps - Transaction
 * @param {Row} saved - Record that keeps its words
 * @returns {Promise<Filed>} The record, marked as seen again */
async function seenAgain({ store, clock }, saved) {
  await store.run('UPDATE review_followups SET seen_at=? WHERE id=?', [
    clock.now(),
    saved.id,
  ]);
  return filedOf(saved, false);
}

/** Write a new record, or let the report take one over.
 * @param {ServiceDeps} deps - Transaction
 * @param {Pick<Filing,'project'|'job'|'rule'>} filing - Where it comes from
 * @param {Finding} item - What was noticed
 * @returns {Promise<Filed>} The record */
async function write(deps, { project, job, rule }, item) {
  const root = { id: job?.id ?? '', projectId: project.id };
  let hidden = false;
  if (job) {
    hidden = await readsPersonal({ deps, root: job });
  }
  const head = job?.metadata.baseCommit ?? project.defaultBranch ?? 'HEAD';
  const id = await report(
    { deps, root: /** @type {Job} */ (root), project },
    { reviewId: root.id, head: String(head) },
    { ...item, blocks: false, rule },
    { rule, hidden }
  );
  const subject = job ? { kind: 'job', id: job.id } : null;
  await deps.tx.append('job.updated', subject, { projectId: project.id });
  // A private report does not take over a record others can read, and one a
  // person dismissed stays so.
  const row = await deps.store.get(
    'SELECT * FROM review_followups WHERE id=?',
    [id]
  );
  return filedOf(/** @type {Row} */ (row), true);
}

/** Keep everyone who filed it with the record, for whoever fixes it.
 * @param {ServiceDeps} deps - Transaction
 * @param {string} id - Record
 * @param {string} by - Filing job, or `person:<id>` who reported it */
async function noteFiler({ store }, id, by) {
  const row = await store.get(
    'SELECT filed_by FROM review_followups WHERE id=?',
    [id]
  );
  const known = row?.filed_by ? String(row.filed_by).split(',') : [];
  await store.run('UPDATE review_followups SET filed_by=? WHERE id=?', [
    [...new Set([...known, by])].join(','),
    id,
  ]);
}

/** @param {string} by - Who filed a bug
 * @returns {boolean} Whether a person reported it, not a job */
const isPerson = by => by.startsWith('person:');

/** Note on the fix which jobs filed its bugs, and who reported them: those
 * people had a part in it (`contributors` in the merge queue).
 * @param {ServiceDeps} deps - Transaction
 * @param {string} job - The fix job
 * @param {Followup[]} items - What it claims */
export async function markFilers({ store }, job, items) {
  const rows = await store.all(
    `SELECT filed_by FROM review_followups WHERE filed_by IS NOT NULL AND id IN ${sqlList(items)}`,
    items.map(item => item.id)
  );
  if (!rows.length) {
    return;
  }
  const row = await store.get('SELECT metadata FROM jobs WHERE id=?', [job]);
  const metadata = fromJson(row?.metadata, {});
  const filers = rows.flatMap(({ filed_by: ids }) => String(ids).split(','));
  const filedBy = new Set([
    ...(metadata.filedBy ?? []),
    ...filers.filter(by => !isPerson(by)),
  ]);
  const filedFor = new Set([
    ...(metadata.filedFor ?? []),
    ...filers.filter(isPerson),
  ]);
  await store.run('UPDATE jobs SET metadata=? WHERE id=?', [
    toJson({ ...metadata, filedBy: [...filedBy], filedFor: [...filedFor] }),
    job,
  ]);
}

/** A bug already on record keeps its words: a report that may be acted on less
 * must not rewrite them, and only a fix the daemon closed opens again.
 * @param {ServiceDeps} deps - Transaction
 * @param {Filing} filing - What was noticed
 * @returns {Promise<Filed>} The record */
async function save(deps, filing) {
  const { project, job, bug, rule } = filing;
  const item = findingOf(bug);
  const source = digest(project.source);
  const saved = await matchingReport(
    deps,
    { project: project.id, source },
    item,
    [item]
  );
  if (
    saved?.source_digest === source &&
    saved.dismissed_by !== KEEPER &&
    !trustsMore(saved, rule)
  ) {
    return seenAgain(deps, saved);
  }
  // Opening a record again or taking one over counts too.
  if (job && saved?.work_id !== job.id) {
    await assertMayFileMore(deps, job);
  }
  return write(deps, filing, item);
}

/** A review reads what strangers wrote and reports in its findings, so only
 * other jobs file.
 * @param {ServiceDeps} deps - Transaction
 * @param {Filing} filing - What was noticed
 * @returns {Promise<Filed>} The record */
async function add(deps, filing) {
  const { job } = filing;
  if (job && job.kind !== 'agent') {
    throw forbidden(`A ${job.kind} job files no bugs: put it in your report`);
  }
  const filed = await save(deps, filing);
  for (const by of [job?.id, filing.asker]) {
    if (by) {
      await noteFiler(deps, filed.id, by);
    }
  }
  return filed;
}

/** @param {ServiceDeps} deps - Services
 * @returns {(filing: Filing) => Promise<Filed>} Files one noticed bug, or
 * finds the record it already has. */
export const makeAdd = deps => filing => deps.tx.run(() => add(deps, filing));
