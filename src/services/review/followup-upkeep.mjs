import { DAY_MS, MINUTE_MS } from '#core/constants.mjs';
import { isVespiaryError } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { fromJson } from '#store/columns.mjs';
import { assignments } from '#store/sql.mjs';

import { createAuditService } from '../audit.mjs';
import { passing } from '../ci.mjs';
import { getValue, setValue } from '../kv.mjs';
import { outcomesOf, verifiedLanding, workIds } from './followup-outcomes.mjs';
import {
  followupOutcomes,
  KEEPER,
  KNOWN_CHECK,
  mayExpire,
  refOf,
  REOPENED,
  TRIAGED,
  worthFiling,
} from './followup-rules.mjs';
import { tellStuck, usedUp } from './followup-stuck.mjs';
import { reportersOf, settledWork, workStates } from './followup-work.mjs';
import { policyFor } from './policy.mjs';

/** @import {ProjectsService,SettingsService,ServiceDeps} from '../types.d.ts' */
/** @import {Finding} from '#src/review/contract.mjs' */
/** @import {Row,SqlValue} from '#store/types.d.ts' */
/** @import {makeCleanUp} from './followup-jobs.mjs' */
/** @import {Work} from './followup-work.mjs' */
/** @typedef {{landed?:boolean,gone?:string}} Place What the target says of one record */
/** @typedef {{id:string,projectId:string,file:string,symbol:string,head:string,base:string|null,onTarget:boolean,checkedAt:number,seenAt:number}} Site */
/** @typedef {(sites:Site[])=>Promise<Map<string,Place>>} Inspect */
/** @typedef {Record<string,SqlValue>} Change Columns to update */
/** @typedef {{branch:string,sha:string,since:number}} Green A default branch whose CI passes */
/** @typedef {{work:Work|undefined,place:Place|undefined,green?:Green,now:number}} Facts What became of the work that reported a record, and what the target says */

/** Records judged at a time, so an old list never holds up the daemon. */
const BATCH = 50;
const RECHECK_MS = 2 * MINUTE_MS;
const EXPIRE_MS = 30 * DAY_MS;
const EVERYTHING = { projects: null, private: true };
const FIRST_PASS = { namespace: 'followups', key: 'first-pass' };

/** @param {Row} row - Record
 * @returns {Finding} Its newest report */
const findingOf = row => fromJson(row.finding, {});

/** @param {Row} row - Record
 * @returns {boolean} Whether it is a failed check no reviewed change caused */
const isCheck = row =>
  findingOf(row).class === 'failing-check' && row.reason !== TRIAGED;

/** @param {Row} row - Record
 * @returns {boolean} Whether it is about code the target already has */
const onTarget = row =>
  Boolean(row.landed) ||
  isCheck(row) ||
  findingOf(row).origin === 'out-of-scope';

/** @param {string} reason - Why it no longer applies
 * @param {number} now - Current time
 * @returns {Change} Closes the record */
const close = (reason, now) => ({
  dismissed_at: now,
  dismissed_by: KEEPER,
  dismissal_reason: reason,
});

/** Only a job that was to fix it and ran counts as a try.
 * @param {Row} row - Claimed record
 * @param {Work|undefined} work - The job, unless it was deleted
 * @returns {Change} Gives it back to the list */
const release = (row, work) => ({
  job_id: null,
  evidence: null,
  tries: Number(row.tries) + Number(!work || (work.followups && work.ran)),
});

/** @param {Work} work - Job that fixed it
 * @param {string} evidence - Its reviewer's or its own word
 * @returns {string} Note saying which work fixed the record. */
const fixedBy = (work, evidence) =>
  `Fixed by “${work.title}”. ${evidence}`.trim();

/** @typedef {{outcomes:ReturnType<typeof followupOutcomes>,hidden:boolean}} Answers A job's report, and whether it may quote personal notes */

/** Quote the job, unless that would show personal notes on a shared record.
 * @param {Row} row - Claimed record
 * @param {Work} work - The job
 * @param {Answers|undefined} answers - Its report
 * @returns {string} What the job reported about the record, empty if it did
 * not. */
function quote(row, work, answers) {
  const outcome = answers?.outcomes.get(refOf(row.fingerprint));
  if (!outcome) {
    return '';
  }
  return answers?.hidden && !row.private_context
    ? `See the report of “${work.title}”.`
    : scrubText(outcome.detail, 500);
}

/** Read once what a finished job says of one follow-up.
 * @param {Row} row - Claimed record
 * @param {Work} work - The job
 * @param {Answers|undefined} answers - Its report
 * @param {number} now - Current time
 * @returns {Change} What changes */
function answered(row, work, answers, now) {
  const outcome = answers?.outcomes.get(refOf(row.fingerprint));
  const detail = quote(row, work, answers);
  if (outcome?.status === 'already fixed') {
    return close(`Already fixed. ${detail}`, now);
  }
  if (outcome?.status === 'needs a person') {
    return { ...release(row, work), question: detail, seen_at: now };
  }
  if (outcome?.status === 'open') {
    return { ...release(row, work), seen_at: now };
  }
  // A job queued before jobs answered per follow-up was about all of them.
  if (work.state === 'ended' || (!outcome && work.followups)) {
    return release(row, work);
  }
  return work.state === 'landed'
    ? close(fixedBy(work, detail), now)
    : { evidence: detail };
}

/** Follow a record some job took over until that work lands or ends.
 * @param {Row} row - Claimed record
 * @param {Work|undefined} work - The job
 * @param {Answers|undefined} answers - Its report
 * @param {number} now - Current time
 * @returns {Change} What changes */
function settle(row, work, answers, now) {
  if (!work) {
    return release(row, work);
  }
  const outcome = outcomesOf(row)[row.job_id];
  if (outcome) {
    return work.state === 'active' &&
      !work.dismissed &&
      now - work.updatedAt < EXPIRE_MS
      ? {}
      : release(row, work);
  }
  if (work.finished && row.evidence === null) {
    return answered(row, work, answers, now);
  }
  if (work.state === 'landed') {
    return close(fixedBy(work, row.evidence ?? ''), now);
  }
  // Work nobody touched for so long will not land either, and nor will work
  // whose review a person dismissed, unless it was approved or queued anyway.
  return work.state === 'ended' ||
    work.dismissed ||
    now - work.updatedAt >= EXPIRE_MS
    ? release(row, work)
    : {};
}

/** Records from before the list had a bar, and one per place.
 * @param {Row} row - Record nobody works on
 * @returns {string|undefined} Why it does not belong on the list */
function misfiled(row) {
  if (row.duplicate) {
    return 'Reported more than once';
  }
  return isCheck(row) || row.reason === TRIAGED || worthFiling(findingOf(row))
    ? undefined
    : 'Minor, so it stays in its review report';
}

/** @param {Row} row - Record nobody works on
 * @param {number} now - Current time
 * @returns {boolean} True once an expirable record has not been seen for too
 * long. */
const expired = (row, now) =>
  now - Number(row.seen_at) >= EXPIRE_MS &&
  (isCheck(row) || mayExpire(findingOf(row)));

/** A reviewer saw the check fail before all of CI passed on the branch. A new
 * report opens the record again, so a check CI does not run is not lost.
 * @param {Row} row - Record nobody works on
 * @param {Facts} facts - What is known
 * @returns {string|undefined} Why it is no problem any more */
const passesNow = (row, { work, green }) =>
  green &&
  isCheck(row) &&
  (work?.base ?? green.branch) === green.branch &&
  Number(row.seen_at) < green.since
    ? `CI passes on ${green.branch} at ${green.sha.slice(0, 7)}`
    : undefined;

/** @param {Facts} facts - What is known
 * @returns {boolean} Whether the fix is on the target branch. */
const hasLanded = ({ work, place }) =>
  work?.state === 'landed' || Boolean(place?.landed);

/** Decide whether an open record still applies.
 * @param {Row} row - Record nobody works on
 * @param {Facts} facts - What is known
 * @returns {Change} What changes */
function judge(row, facts) {
  const { work, place, now } = facts;
  const wrong = misfiled(row);
  if (wrong) {
    return close(wrong, now);
  }
  const landed = hasLanded(facts);
  const there = landed || onTarget(row);
  const over = place?.gone ?? (there ? undefined : work?.reason);
  if (over) {
    return { ...close(over, now), unlanded: Number(!landed) };
  }
  const passes = passesNow(row, facts);
  if (passes || expired(row, now)) {
    return close(passes ?? 'Nobody reported it again for 30 days', now);
  }
  return {
    ...(there && !row.landed && { landed: 1 }),
    ...(isCheck(row) && row.reason !== KNOWN_CHECK && { reason: KNOWN_CHECK }),
  };
}

/** Work can land after all, for example when somebody puts it back in the
 * merge queue. Then the defect it left behind is on the target.
 * @param {Row} row - Record closed before its work landed
 * @param {Facts} facts - What is known
 * @returns {Change} What changes */
function revisit(row, facts) {
  if (hasLanded(facts)) {
    return facts.place?.gone ? { unlanded: 0 } : { ...REOPENED, landed: 1 };
  }
  return facts.now - Number(row.dismissed_at) >= EXPIRE_MS
    ? { unlanded: 0 }
    : {};
}

/** @param {ServiceDeps} deps - Services
 * @param {Row[]} rows - Records jobs took over
 * @param {Map<string,Work>} works - Those jobs
 * @returns {Promise<Map<string,Answers>>} Reports of the finished ones */
async function readAnswers({ store }, rows, works) {
  const answers = new Map();
  for (const id of new Set(rows.map(row => row.job_id))) {
    if (works.get(id)?.finished) {
      const row = await store.get(
        `SELECT text, (SELECT COUNT(*) FROM job_personal_context c WHERE c.job_id=r.job_id) AS notes
         FROM job_results r WHERE job_id=?`,
        [id]
      );
      answers.set(id, {
        outcomes: followupOutcomes(String(row?.text ?? '')),
        hidden: Number(row?.notes) > 0,
      });
    }
  }
  return answers;
}

/** Save one decision, unless the record changed since it was read.
 * @param {ServiceDeps} deps - Transaction
 * @param {Row} row - Record as judged
 * @param {Change} change - Decision
 * @returns {Promise<boolean>} False when the record changed in between. */
async function apply({ store, clock }, row, change) {
  const { set, params } = assignments({ checked_at: clock.now(), ...change });
  const result = await store.run(
    `UPDATE review_followups SET ${set} WHERE id=? AND issue_url IS NULL AND seen_at=?
     AND COALESCE(dismissed_at,0)=? AND COALESCE(job_id,'')=? AND review_outcomes=?`,
    [
      ...params,
      row.id,
      row.seen_at,
      row.dismissed_at ?? 0,
      row.job_id ?? '',
      row.review_outcomes,
    ]
  );
  return result.changes > 0;
}

/** @param {Row} row - Record nobody works on
 * @param {Map<string,Work>} works - Work items that reported them
 * @returns {Site} Where to look on the target */
function siteOf(row, works) {
  const { file, symbol } = findingOf(row).location ?? {};
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    file,
    symbol,
    head: String(row.head),
    base: works.get(row.work_id)?.base ?? null,
    onTarget: !row.unlanded && onTarget(row),
    checkedAt: Number(row.checked_at),
    seenAt: Number(row.seen_at),
  };
}

/** Judge the records that waited longest. Reads happen first, so the
 * transaction only holds the updates.
 * @param {ServiceDeps} deps - Services
 * @param {Inspect} inspect - Reads the target */
async function sweep(deps, inspect) {
  const { store, clock } = deps;
  const rows = await store.all(
    `SELECT * FROM review_followups WHERE (dismissed_at IS NULL OR unlanded = 1)
     AND issue_url IS NULL AND checked_at<=? ORDER BY checked_at, id LIMIT ?`,
    [clock.now() - RECHECK_MS, BATCH]
  );
  if (!rows.length) {
    return;
  }
  const taken = rows.filter(row => row.job_id !== null);
  const free = rows.filter(row => row.job_id === null);
  const works = await workStates(deps, workIds(rows));
  const reports = await readAnswers(deps, taken, works);
  const places = await inspect(free.map(row => siteOf(row, works)));
  const greens = await passing(deps, [
    ...new Set(free.filter(isCheck).map(row => String(row.project_id))),
  ]);
  /** @param {Row} row - Record
   * @returns {Change} What changes */
  const decide = row => {
    const now = clock.now();
    const verified = verifiedLanding(row, works);
    if (verified) {
      return close(fixedBy(verified.work, verified.detail), now);
    }
    if (row.job_id !== null) {
      const work = works.get(row.job_id);
      return settle(row, work, reports.get(row.job_id), now);
    }
    const work = settledWork(reportersOf(row), works);
    const place = places.get(String(row.id));
    const green = greens.get(String(row.project_id));
    const facts = { work, place, green, now };
    return row.dismissed_at === null ? judge(row, facts) : revisit(row, facts);
  };
  /** @param {Row} row - Record given back by its job
   * @returns {string} What that job said about it */
  const reported = row => {
    const work = works.get(row.job_id);
    return work ? quote(row, work, reports.get(row.job_id)) : '';
  };
  await save(deps, rows, { decide, reported });
}

/** Save what was decided, and record it.
 * @param {ServiceDeps} deps - Services
 * @param {Row[]} rows - Judged records
 * @param {{decide:(row:Row)=>Change,reported:(row:Row)=>string}} judged - Verdicts */
async function save(deps, rows, { decide, reported }) {
  await deps.tx.run(async () => {
    const dismissed = [];
    const reopened = [];
    const stuck = [];
    const projects = new Map();
    for (const row of rows) {
      const change = decide(row);
      const saved = await apply(deps, row, change);
      if (!saved || !Object.keys(change).length) {
        continue;
      }
      projects.set(row.project_id, row.work_id);
      if (usedUp(row, change.tries)) {
        stuck.push({ row, reported: reported(row) });
      }
      if (change.dismissed_at) {
        dismissed.push({ id: row.id, reason: change.dismissal_reason });
      } else if (change.dismissed_at === null) {
        reopened.push({ id: row.id });
      }
    }
    await recordChanges(deps, { dismiss: dismissed, reopen: reopened });
    await tellStuck(deps, stuck);
    for (const [projectId, id] of projects) {
      await deps.tx.append('job.updated', { kind: 'job', id }, { projectId });
    }
  });
}

/** @param {ServiceDeps} deps - Transaction
 * @param {Record<string,{id:string}[]>} changes - Records by what happened to them */
async function recordChanges(deps, changes) {
  for (const [name, items] of Object.entries(changes)) {
    if (items.length) {
      await createAuditService(deps).record({
        actor: KEEPER,
        via: 'daemon',
        action: `followup.${name}`,
        data: { items },
      });
    }
  }
}

/** Tell the owner once what the first pass over an existing list did.
 * @param {ServiceDeps} deps - Services
 * @param {number} person - Follow-ups that need a person */
async function announce(deps, person) {
  const { store, clock, tx } = deps;
  const row = await store.get(
    `SELECT COUNT(CASE WHEN dismissed_by=? THEN 1 END) AS closed,
       COUNT(CASE WHEN reason=? AND dismissed_at IS NULL THEN 1 END) AS checks FROM review_followups`,
    [KEEPER, KNOWN_CHECK]
  );
  const closed = Number(row?.closed);
  const checks = Number(row?.checks);
  await tx.run(async () => {
    await setValue(deps, { ...FIRST_PASS, value: { at: clock.now() } });
    if (closed || checks) {
      await tx.append(
        'alert',
        { kind: 'followups', id: 'first-pass' },
        {
          kind: 'followups.tidied',
          level: 'info',
          alertTitle: 'Follow-ups tidied up',
          text: `Closed as minor or out of date: ${closed}. Failed checks moved to the known problems of their project: ${checks}. Follow-ups that need you: ${person}.`,
        }
      );
    }
  });
}

/** @typedef {ServiceDeps & {projects:ProjectsService,settings:SettingsService}} Deps */

/** Nothing would review and land the fixes where review loops are off.
 * @param {Deps} deps - Services
 * @param {string} id - Project
 * @returns {Promise<boolean>} Whether review loops are on and not paused. */
async function reviewsWork({ projects, settings }, id) {
  const project = await projects.get(id, { idOnly: true });
  const { enabled, paused } = await policyFor(settings, project);
  return enabled && !paused;
}

/** @param {Deps} deps - Services
 * @param {ReturnType<typeof makeCleanUp>} cleanUps - Clean-up jobs */
async function cleanUpDaily(deps, { cleanUp, cleanUps, postpone }) {
  const { review } = await deps.settings.get('swarm');
  if (!review.autoCleanUp) {
    return;
  }
  const projects = await cleanUps(EVERYTHING, KEEPER);
  for (const { projectId, open, due } of projects) {
    if (!open || !due) {
      continue;
    }
    try {
      const reviewed = await reviewsWork(deps, projectId);
      if (reviewed) {
        await cleanUp(EVERYTHING, projectId, { by: KEEPER });
      }
    } catch (err) {
      if (!isVespiaryError(err)) {
        throw err;
      }
      deps.log.warn({ err, projectId }, 'Could not queue a clean-up job');
      await postpone(projectId);
    }
  }
}

/** @param {Deps} deps - Services
 * @param {ReturnType<typeof makeCleanUp>} cleanUps - Clean-up jobs
 * @param {(scope:typeof EVERYTHING)=>Promise<{person:number}>} counts - Open records
 * @returns {(inspect?: Inspect) => Promise<void>} One upkeep pass over the
 * follow-ups. */
export const makeTick =
  (deps, cleanUps, counts) =>
  /** Close what no longer applies, one small batch per call.
   * @param {Inspect} [inspect] - Reads the target, when this node has a clone */
  async (inspect = async () => new Map()) => {
    await sweep(deps, inspect);
    const unchecked = await deps.store.get(
      'SELECT 1 FROM review_followups WHERE checked_at=0 AND dismissed_at IS NULL AND issue_url IS NULL LIMIT 1'
    );
    if (unchecked) {
      return;
    }
    const announced = await getValue(
      deps,
      FIRST_PASS.namespace,
      FIRST_PASS.key
    );
    if (!announced) {
      const { person } = await counts(EVERYTHING);
      await announce(deps, person);
    }
    await cleanUpDaily(deps, cleanUps);
  };
