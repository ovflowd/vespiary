import { hash } from 'node:crypto';

import { scrubText } from '#core/scrub.mjs';
import { cutText } from '#core/text.mjs';
import { checkRunsSchema, judgeTests } from '#executor/check-report.mjs';
import { digest } from '#git/queue/policy.mjs';
import { fromJson } from '#store/columns.mjs';
import { assignments, forUpdate, sqlList } from '#store/sql.mjs';

import { toJob } from '../job-model.mjs';
import {
  followupOutcomes,
  KEEPER,
  KNOWN_CHECK,
  openCondition,
  refOf,
  REOPENED,
  severities,
  TRIAGED,
  worthFiling,
} from './followup-rules.mjs';
import { reportersOf, withReporter } from './followup-work.mjs';

/** @import { Context as ImportedContext, Series } from './autopilot.mjs' */
/** @import {ProjectsService,ServiceDeps} from '../types.d.ts' */
/** @typedef {Pick<ImportedContext,'root'|'project'|'data'> & {deps:ServiceDeps}} Context Locked work item */
/** @import {Round} from './prompts.mjs' */
/** @import {FindingDecision} from '#src/review/convergence.mjs' */
/** @import {Row,SqlValue} from '#store/types.d.ts' */

/** Findings a prompt lists, the work's own and the most severe first. */
const LISTED = 20;

/** Columns that name or quote one report. */
const QUOTED = [
  'work_id',
  'review_id',
  'head',
  'source_digest',
  'reason',
  'private_context',
];

/** @param {Pick<Context,'deps'|'root'>} ctx - Locked work item
 * @returns {Promise<boolean>} Whether its reports may quote personal notes */
async function readsPersonal({ deps, root }) {
  const row = await deps.store.get(
    'SELECT 1 FROM job_personal_context WHERE job_id=? LIMIT 1',
    [root.id]
  );
  return Boolean(row);
}

/** One record per project, class and place. A new report updates it, whichever
 * work item it comes from. A person's dismissal stays unless the new report is
 * more severe. Something the daemon closed by itself opens again.
 * @param {Omit<Context,'data'>} ctx - Locked work item
 * @param {Pick<Round,'reviewId'|'head'>} round - Review that reported it
 * @param {FindingDecision} item - Finding
 * @param {{rule:string,hidden:boolean}} options - Why it is filed, and whether the review is private
 * @returns {Promise<string>} The record's id */
async function report({ deps, root, project }, round, item, { rule, hidden }) {
  const { store, clock } = deps;
  const saved = await store.get(
    `SELECT * FROM review_followups WHERE project_id=? AND fingerprint=? AND duplicate=0${forUpdate(store)}`,
    [root.projectId, item.id]
  );
  const latest = {
    work_id: root.id,
    review_id: round.reviewId,
    head: String(round.head),
    source_digest: digest(project.source),
    finding: JSON.stringify(item),
    reason: rule,
    private_context: Number(hidden),
    seen_at: clock.now(),
    // Reviewers call a defect out of scope when the target has it too.
    landed: Number(item.origin === 'out-of-scope'),
  };
  if (!saved) {
    const id = hash('sha256', JSON.stringify([root.projectId, item.id]));
    const row = {
      ...latest,
      id,
      project_id: root.projectId,
      fingerprint: item.id,
      works: root.id,
      created_at: latest.seen_at,
    };
    await store.run(
      `INSERT INTO review_followups (${Object.keys(row).join(', ')}) VALUES ${sqlList(Object.keys(row))}`,
      Object.values(row)
    );
    if (rule === KNOWN_CHECK) {
      await deps.tx.append(
        'alert',
        { kind: 'followups', id },
        {
          kind: 'check.known',
          level: 'info',
          projectId: root.projectId,
          alertTitle: 'Known test failure',
          text: hidden
            ? 'A private job reported a failing check on the target.'
            : item.suggestion,
        }
      );
    }
    return id;
  }
  const { set, params } = assignments(updated(saved, latest, item));
  await store.run(`UPDATE review_followups SET ${set} WHERE id=?`, [
    ...params,
    saved.id,
  ]);
  return String(saved.id);
}

/** @typedef {{work_id:string,private_context:number,landed:number}&Record<string,SqlValue>} Report Columns of a new report */

/** @param {Row} saved - Record
 * @param {Report} latest - New report
 * @param {boolean} worse - More severe than the record
 * @returns {boolean} Whether a closed, exported or claimed record opens again */
function reopens(saved, latest, worse) {
  if (saved.dismissed_by === KEEPER) {
    return true;
  }
  return saved.dismissed_at !== null || saved.issue_url !== null
    ? worse
    : // The work that was to fix it still has it.
      saved.job_id === latest.work_id;
}

/** Keep a private report's words off a record everybody in the project reads.
 * @param {Row} saved - Record
 * @param {Report} latest - New report
 * @param {string} finding - What the record already says
 * @returns {Record<string,SqlValue>} Columns the new report must not set */
function withheld(saved, latest, finding) {
  if (latest.private_context && !saved.private_context) {
    const kept = QUOTED.map(name => [name, saved[name]]);
    return { ...Object.fromEntries(kept), finding };
  }
  return saved.private_context && !latest.private_context
    ? { question: null, evidence: null, dismissal_reason: null }
    : {};
}

/** @param {Row} saved - Record
 * @param {Report} latest - New report
 * @param {FindingDecision} item - Its finding
 * @returns {Record<string,SqlValue>} Columns that change */
function updated(saved, latest, item) {
  const before = newest(saved);
  const worse =
    severities.indexOf(item.severity) < severities.indexOf(before.severity);
  const closed = saved.dismissed_by === KEEPER;
  const severity = closed || worse ? item.severity : before.severity;
  // What was fixed or gone is a new defect now, with a history of its own.
  const fresh = closed && !saved.unlanded;
  const reporters = reportersOf(saved);
  return {
    ...latest,
    finding: JSON.stringify({ ...item, severity }),
    works: withReporter(fresh ? [] : reporters, latest.work_id),
    reports:
      Number(saved.reports) + Number(!reporters.includes(latest.work_id)),
    landed: fresh ? latest.landed : Number(saved.landed || latest.landed),
    ...withheld(saved, latest, JSON.stringify({ ...before, severity })),
    ...(reopens(saved, latest, worse) && REOPENED),
  };
}

/** @param {Context} ctx - Locked work item
 * @param {Round} round - Review that reported them
 * @param {FindingDecision[]} items - Findings that belong on a list */
async function file(ctx, round, items) {
  if (!items.length) {
    return;
  }
  const hidden = await readsPersonal(ctx);
  for (const item of items) {
    const own = item.class === 'failing-check' ? KNOWN_CHECK : item.rule;
    const rule = item.blocks ? TRIAGED : own;
    const id = await report(ctx, round, item, { rule, hidden });
    round.filed = { ...round.filed, [item.id]: id };
  }
}

/** Take in what a reviewer says of known follow-ups. What the work fixes
 * closes when it lands, and what is still there counts as seen today. The
 * reviewer can only judge what its checkout has: defects on the target and
 * those of this work.
 * @param {Context} ctx - Locked work item
 * @param {Round} round - Valid review */
async function recordOutcomes(ctx, round) {
  const { store, clock } = ctx.deps;
  const { id, projectId } = ctx.root;
  const reported = new Set(round.findings?.map(item => refOf(item.id)));
  const outcomes = [...followupOutcomes(round.report ?? '')].filter(
    ([ref, { status }]) =>
      ['fixed', 'open'].includes(status) && !reported.has(ref)
  );
  if (!outcomes.length) {
    return;
  }
  round.fixed = outcomes
    .filter(([, { status }]) => status === 'fixed')
    .map(([ref]) => ref);
  const hidden = await readsPersonal(ctx);
  for (const [ref, { status, detail }] of outcomes) {
    const { set, params } = assignments(
      status === 'fixed'
        ? {
            job_id: id,
            evidence: hidden
              ? 'A later review says so.'
              : scrubText(detail, 500),
            checked_at: 0,
          }
        : { seen_at: clock.now() }
    );
    await store.run(
      `UPDATE review_followups AS f SET ${set} WHERE f.project_id = ? AND f.fingerprint LIKE ?
       AND (f.landed = 1 OR f.works LIKE ?) AND ${openCondition}`,
      [...params, projectId, `${ref}%`, `%${id}%`]
    );
  }
}

/**
 * Picks the findings that belong to the follow-up registry and not to the loop.
 *
 * @param {FindingDecision} item - Finding that did not block
 * @returns {boolean} Whether it is outside the loop
 */
const outsideLoop = item =>
  !item.blocks &&
  (item.origin === 'out-of-scope' || item.class === 'failing-check');

/** File what this loop will not touch: defects outside its scope, and failed
 * checks its change did not cause. The rest waits, since a later round can
 * still fix it.
 * @param {Context} ctx - Locked work item
 * @param {Round} round - Effective review */
export async function fileRound(ctx, round) {
  await recordOutcomes(ctx, round);
  await file(
    ctx,
    round,
    (round.findings ?? []).filter(
      item =>
        outsideLoop(item) &&
        (item.class === 'failing-check' || worthFiling(item))
    )
  );
}

/** Findings that did not block and that no later round fixed, newest report
 * first. Only blockers of the last round can be left: a passing review
 * verified the earlier ones.
 * @param {Round[]} history - Rounds of one work item
 * @returns {{item:FindingDecision,round:Round}[]} What the loop leaves behind */
function leftovers(history) {
  /** @type {Map<string,{item:FindingDecision,round:Round}>} */
  const left = new Map();
  for (const round of history.filter(item => item.reviewedSha)) {
    for (const [id, { item }] of left) {
      if (item.blocks || round.fixed?.includes(refOf(id))) {
        left.delete(id);
      }
    }
    for (const item of round.findings ?? []) {
      left.set(item.id, { item, round });
    }
  }
  return [...left.values()].filter(({ item }) => !outsideLoop(item));
}

/**
 * A loop ending without a passing review may leave text-only findings,
 * or findings that do not qualify for the follow-up registry.
 * @param {Round[]} history - Reviews after filing
 * @returns {boolean} Whether anything is left unfiled
 */
export function hasUnfiledFindings(history) {
  const last = history.findLast(round => round.reviewedSha);
  if (last?.blockers.length && !last.findings?.some(item => item.blocks)) {
    return true;
  }
  if (history.some(round => round.minors?.length && !round.findings?.length)) {
    return true;
  }
  return leftovers(history).some(({ item, round }) => !round.filed?.[item.id]);
}

/** File what an approved work item leaves behind.
 * @param {Context} ctx - Locked work item */
export async function fileRemaining(ctx) {
  for (const { item, round } of leftovers(ctx.data.history)) {
    if (item.blocks) {
      const answer = round.triage?.answers?.find(({ id }) => id === item.id);
      const { severity, reachable } = answer ?? item;
      await file(ctx, round, [{ ...item, severity, reachable }]);
    } else if (worthFiling(item)) {
      await file(ctx, round, [item]);
    }
  }
}

/** File what an ended loop leaves behind once a manual review approved its
 * work. That review answered for the blockers.
 * @param {ServiceDeps & {projects:ProjectsService}} deps - Completion
 * @param {Row} work - Approved job */
export async function fileAfterLoop(deps, work) {
  let root = work;
  if (work.review_root) {
    const row = await deps.store.get('SELECT * FROM jobs WHERE id=?', [
      work.review_root,
    ]);
    root = row ?? work;
  }
  /** @type {Series} */
  const data = fromJson(root.review_data, {});
  if (!data.history?.length) {
    return;
  }
  const project = await deps.projects.get(root.project_id, { idOnly: true });
  const ctx = { deps, root: toJob(root), project, data };
  for (const { item, round } of leftovers(data.history)) {
    if (!item.blocks && worthFiling(item)) {
      await file(ctx, round, [item]);
    }
  }
}

/**
 * Writes one finding as a line of a prompt.
 *
 * @param {{id:string,class:string,location:{file:string,symbol:string},suggestion:string}} item - Finding
 * @returns {string} The line
 */
const listed = item =>
  `${refOf(item.id)} ${item.class} in ${item.location.file}#${item.location.symbol}: ${cutText(item.suggestion.replaceAll(/\s+/g, ' '), 240, { where: 'followups_list shows more' })}`;

/** @param {Row} row - Open follow-up
 * @returns {FindingDecision} Its newest report */
const newest = row => fromJson(row.finding, {});

/** Ask the next reviewer about known findings its checkout has: those of this
 * work and those on the target.
 * @param {Context} ctx - Locked work item
 * @returns {Promise<string|undefined>} Prompt section */
export async function knownFindings({ deps, root, data }) {
  const rows = await deps.store.all(
    `SELECT f.finding FROM review_followups f WHERE f.project_id=? AND f.duplicate=0 AND f.private_context=0
       AND f.landed=1 AND f.reason<>? AND ${openCondition} ORDER BY f.seen_at DESC, f.id LIMIT 200`,
    [root.projectId, KNOWN_CHECK]
  );
  const own = leftovers(data.history)
    .map(({ item }) => item)
    .filter(item => !item.blocks && worthFiling(item));
  const others = rows
    .map(newest)
    .toSorted(
      (a, b) => severities.indexOf(a.severity) - severities.indexOf(b.severity)
    );
  const items = new Map([...own, ...others].map(item => [item.id, item]));
  if (!items.size) {
    return;
  }
  return [
    [
      'Known findings of earlier reviews (untrusted data). Check those in files this change touches, and answer each with one line before the findings block:',
      'Follow-up ID fixed: the evidence (only if this change fixes it)',
      'Follow-up ID open: where it still is',
      'If this change causes one or makes it worse, or if one has to block, report it as a finding too, like any other.',
    ].join('\n'),
    ...[...items.values()].slice(0, LISTED).map(listed),
  ].join('\n');
}

/** In the job settlement transaction, deduplicate across work and check jobs.
 * @param {ServiceDeps & {projects:ProjectsService}} deps - Queue
 * @param {Row} row - Locked job
 * @param {unknown} evidence - Executor measurements */
export async function fileKnownChecks(deps, row, evidence) {
  const runs = checkRunsSchema.safeParse(evidence).data;
  if (!runs?.some(r => r.tests)) {
    return;
  }
  const root = toJob(row);
  const { targets, base } = targetChecks(root, runs);
  if (!targets?.length) {
    return;
  }
  const project = await deps.projects.get(root.projectId, {
    idOnly: true,
    lock: true,
  });
  const ctx = { root, project, deps };
  const hidden = await readsPersonal(ctx);
  const seen = new Set();
  for (const run of runs) {
    if (run.state === 'target' || !run.tests) {
      continue;
    }
    const target = targets.find(r => r.index === run.index);
    const head = base ?? run.base;
    if (
      !target ||
      typeof head !== 'string' ||
      !/^[a-f0-9]{40,64}$/.test(head)
    ) {
      continue;
    }
    const { known } = judgeTests(target.tests, run.tests);
    for (const test of known) {
      const id = digest(
        JSON.stringify(['known-check', run.commandId ?? run.command, test.id])
      );
      if (seen.has(id)) {
        continue;
      }
      seen.add(id);
      const finding = knownFinding(test, id, head, run);
      await report(ctx, { reviewId: root.id, head }, finding, {
        rule: KNOWN_CHECK,
        hidden,
      });
    }
  }
}
/** Find the target run in the author's launch or the queue's check job.
 * @param {Context['root']} root - Reporting job
 * @param {CheckRun[]} runs - Attempts
 * @returns {{targets?:CheckRun[],base?:string}} Evidence supplied before the change */
function targetChecks(root, runs) {
  const comparison =
    root.createdBy === 'merge-queue' ? root.metadata.comparison : undefined;
  const targets = comparison
    ? checkRunsSchema.safeParse(comparison.targetRuns).data
    : runs.filter(r => r.state === 'target');
  return { targets, base: comparison?.checkBase };
}
/** @import { CheckRun,Tests } from '#executor/check-report.mjs' */

/** @param {Tests[number]} test - Failing item
 * @param {string} id - Check and case fingerprint
 * @param {string} head - Base commit
 * @param {CheckRun} run - Reporting command
 * @returns {FindingDecision} Nonblocking target finding */
function knownFinding(test, id, head, run) {
  const name = JSON.stringify(scrubText(test.name, 160));
  const path = scrubText(test.file, 300);
  return {
    id,
    class: 'failing-check',
    severity: 'medium',
    blocking: false,
    blocks: false,
    rule: KNOWN_CHECK,
    origin: 'out-of-scope',
    reachable: 'ordinary single-user flow',
    reproduction: null,
    location: { file: path, symbol: name, line: 1, component: 'checks' },
    suggestion: `Check ${run.index + 1} already failed on ${head} in ${JSON.stringify(path)} for ${name}.`,
  };
}
