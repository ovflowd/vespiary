import { hash } from 'node:crypto';

import { cutText } from '#core/text.mjs';
import { digest } from '#git/queue/policy.mjs';
import { fromJson, toJson } from '#store/columns.mjs';
import { assignments, forUpdate, sqlList } from '#store/sql.mjs';

import { toJob } from '../job-model.mjs';
import { matchingReport } from './followup-match.mjs';
import { recordOutcomes } from './followup-outcomes.mjs';
import {
  KEEPER,
  KNOWN_CHECK,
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
 * @param {string} [reviewId] - Report that may have read its own personal notes
 * @returns {Promise<boolean>} Whether its reports may quote personal notes */
export async function readsPersonal({ deps, root }, reviewId = root.id) {
  const row = await deps.store.get(
    'SELECT 1 FROM job_personal_context WHERE job_id IN (?, ?) LIMIT 1',
    [root.id, reviewId]
  );
  return Boolean(row);
}

/** One record per project, class and place. A new report updates it, whichever
 * work item it comes from. A person's dismissal stays unless the new report is
 * more severe. Something the daemon closed by itself opens again.
 * @param {Omit<Context,'data'>} ctx - Locked work item
 * @param {Pick<Round,'reviewId'|'head'|'findings'>} round - Review that reported it
 * @param {FindingDecision} item - Finding
 * @param {{rule:string,hidden:boolean,announce?:()=>boolean}} options - Why it is filed, whether the review is private, and whether a new record is told
 * @returns {Promise<string>} The record's id */
export async function report({ deps, root, project }, round, item, options) {
  const { rule, hidden, announce } = options;
  const { store, clock } = deps;
  const source = digest(project.source);
  const saved = await matchingReport(
    deps,
    { project: root.projectId, source },
    item,
    round.findings ?? []
  );
  const latest = {
    work_id: root.id,
    review_id: round.reviewId,
    head: String(round.head),
    source_digest: source,
    finding: JSON.stringify(item),
    reason: rule,
    private_context: Number(hidden),
    seen_at: clock.now(),
    // Reviewers call a defect out of scope when the target has it too.
    landed: Number(item.origin === 'out-of-scope'),
  };
  if (!saved) {
    return create(deps, latest, item, { projectId: root.projectId, announce });
  }
  const { set, params } = assignments(updated(saved, latest, item));
  await store.run(`UPDATE review_followups SET ${set} WHERE id=?`, [
    ...params,
    saved.id,
  ]);
  return String(saved.id);
}

/** @typedef {{work_id:string,private_context:number,landed:number}&Record<string,SqlValue>} Report Columns of a new report */

/** @param {ServiceDeps} deps - Transaction
 * @param {Report} latest - First report of a problem
 * @param {FindingDecision} item - Its finding
 * @param {{projectId:string,announce?:()=>boolean}} options - Project, and whether the new record is told
 * @returns {Promise<string>} The new record's id */
async function create({ store, tx }, latest, item, { projectId, announce }) {
  // A validated review can distinguish an alias from its former card.
  await store.run(
    'DELETE FROM review_followup_aliases WHERE project_id=? AND source_digest=? AND fingerprint=?',
    [projectId, latest.source_digest, item.id]
  );
  const id = hash('sha256', JSON.stringify([projectId, item.id]));
  const row = {
    ...latest,
    id,
    project_id: projectId,
    fingerprint: item.id,
    works: latest.work_id,
    created_at: latest.seen_at,
  };
  await store.run(
    `INSERT INTO review_followups (${Object.keys(row).join(', ')}) VALUES ${sqlList(Object.keys(row))}`,
    Object.values(row)
  );
  if (announce?.()) {
    await tx.append(
      'alert',
      { kind: 'followups', id },
      {
        kind: 'check.known',
        level: 'info',
        projectId,
        alertTitle: 'Known test failure',
        text: latest.private_context
          ? 'A private job reported a failing check on the target.'
          : item.suggestion,
      }
    );
  }
  return id;
}

/** @param {Row} saved - Record
 * @param {boolean} worse - More severe than the record
 * @returns {boolean} Whether a closed or exported record opens again */
function reopens(saved, worse) {
  if (saved.dismissed_by === KEEPER) {
    return true;
  }
  return worse && (saved.dismissed_at !== null || saved.issue_url !== null);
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
    ...((fresh || saved.source_digest !== latest.source_digest) && {
      review_outcomes: '{}',
    }),
    reports:
      Number(saved.reports) + Number(!reporters.includes(latest.work_id)),
    landed: fresh ? latest.landed : Number(saved.landed || latest.landed),
    ...withheld(saved, latest, JSON.stringify({ ...before, severity })),
    ...(reopens(saved, worse) && REOPENED),
  };
}

/** @param {Context} ctx - Locked work item
 * @param {Round} round - Review that reported them
 * @param {FindingDecision[]} items - Findings that belong on a list */
async function file(ctx, round, items) {
  if (!items.length) {
    return;
  }
  const hidden = await readsPersonal(ctx, round.reviewId);
  for (const item of items) {
    const own = item.class === 'failing-check' ? KNOWN_CHECK : item.rule;
    const rule = item.blocks ? TRIAGED : own;
    const id = await report(ctx, round, item, { rule, hidden });
    round.filed = { ...round.filed, [item.id]: id };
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

/** @param {FindingDecision} item - Finding outside the loop
 * @returns {boolean} Whether the registry records it immediately */
const fileOutside = item =>
  outsideLoop(item) && (item.class === 'failing-check' || worthFiling(item));

/** File what this loop will not touch: defects outside its scope, and failed
 * checks its change did not cause. The rest waits, since a later round can
 * still fix it.
 * @param {Context} ctx - Locked work item
 * @param {Round} round - Effective review
 * @returns {Promise<Set<string>>} References explicitly reported open */
export async function fileRound(ctx, round) {
  await file(ctx, round, (round.findings ?? []).filter(fileOutside));
  const hidden = await readsPersonal(ctx, round.reviewId);
  return recordOutcomes(ctx, round, hidden);
}

/** Findings that did not block and that no later round fixed, newest report
 * first. Only blockers of the last round can be left: a passing review
 * verified the earlier ones.
 * @param {Round[]} history - Rounds of one work item
 * @param {string[]} [fixed] - Manual fixes verified on the same head
 * @returns {{item:FindingDecision,round:Round}[]} What the loop leaves behind */
function leftovers(history, fixed = []) {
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
  return [...left.values()].filter(
    ({ item }) => !outsideLoop(item) && !fixed.includes(refOf(item.id))
  );
}

/** @param {Series} data - Review series with its saved manual fixes
 * @param {unknown} head - Exact commit being considered
 * @param {string} [workId] - Work that was reviewed
 * @returns {string[]} Fixes explicitly verified for that work and commit */
const manualFixesFor = (data, head, workId = data.workId) =>
  typeof head === 'string'
    ? (data.manualFixes?.[`${workId}:${head}`] ?? [])
    : [];

/**
 * A loop ending without a passing review may leave text-only findings,
 * or findings that do not qualify for the follow-up registry.
 * @param {Series} data - Reviews after filing
 * @returns {boolean} Whether anything is left unfiled
 */
export function hasUnfiledFindings(data) {
  const { history, landedHead } = data;
  const last = history.findLast(round => round.reviewedSha);
  if (last?.blockers.length && !last.findings?.some(item => item.blocks)) {
    return true;
  }
  if (history.some(round => round.minors?.length && !round.findings?.length)) {
    return true;
  }
  return leftovers(history, manualFixesFor(data, landedHead)).some(
    ({ item, round }) => !round.filed?.[item.id]
  );
}

/** File what an approved work item leaves behind.
 * @param {Context} ctx - Locked work item
 * @param {unknown} head - Exact commit approved or observed on the target */
export async function fileRemaining(ctx, head) {
  const { data } = ctx;
  for (const { item, round } of leftovers(
    data.history,
    manualFixesFor(data, head)
  )) {
    if (item.blocks) {
      const answer = round.triage?.answers?.find(({ id }) => id === item.id);
      const { severity, reachable } = answer ?? item;
      await file(ctx, round, [{ ...item, severity, reachable }]);
    } else if (worthFiling(item)) {
      await file(ctx, round, [item]);
    }
  }
}

/** Carry explicit fixes forward only across approvals of this exact work and head.
 * @param {Context} ctx - Locked work item
 * @param {Round} fresh - Validated approving review
 * @param {Set<string>} opened - References explicitly reported open */
async function rememberManualFixes({ deps, root, data }, fresh, opened) {
  const key = `${fresh.workId}:${fresh.head}`;
  const saved = new Set(manualFixesFor(data, fresh.head, fresh.workId));
  const fixed = new Set(fresh.fixed).union(saved).difference(opened);
  fresh.fixed = [...fixed];
  const known = new Set(
    data.history.flatMap(round =>
      (round.findings ?? [])
        .filter(item => !item.blocks)
        .map(item => refOf(item.id))
    )
  );
  const retained = fixed.intersection(known);
  if (!retained.difference(saved).size && !saved.difference(retained).size) {
    return;
  }
  data.manualFixes ??= {};
  if (retained.size) {
    data.manualFixes[key] = [...retained];
  } else {
    delete data.manualFixes[key];
  }
  await deps.store.run('UPDATE jobs SET review_data=? WHERE id=?', [
    toJson(data),
    root.id,
  ]);
}

/** File what an ended loop leaves behind once a manual review approved its
 * work, including eligible findings from the approving review itself.
 * @param {ServiceDeps & {projects:ProjectsService}} deps - Completion
 * @param {Row} work - Approved job
 * @param {Round} [fresh] - Validated findings from the approving review */
export async function fileAfterLoop(deps, work, fresh) {
  const { store } = deps;
  const locked = await store.get(
    `SELECT * FROM jobs WHERE id=?${forUpdate(store)}`,
    [work.review_root ?? work.id]
  );
  const root = locked ?? work;
  /** @type {Series} */
  const data = fromJson(root.review_data, {});
  if (!data.history?.length && !fresh) {
    return;
  }
  const project = await deps.projects.get(root.project_id, { idOnly: true });
  const history = data.history ?? [];
  const ctx = { deps, root: toJob(root), project, data: { ...data, history } };
  if (fresh) {
    const opened = await fileRound(ctx, fresh);
    await rememberManualFixes(ctx, fresh, opened);
  }
  for (const { item, round } of leftovers(
    fresh ? [...history, fresh] : history
  )) {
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
 * @param {Pick<Context,'root'|'data'|'project'> & {deps:Pick<ServiceDeps,'store'>}} ctx - Locked work item
 * @returns {Promise<string|undefined>} Prompt section */
export async function knownFindings({ deps, root, data, project }) {
  const source = digest(project.source);
  const rows = await deps.store.all(
    `SELECT f.fingerprint,f.finding FROM review_followups f WHERE f.project_id=? AND f.source_digest=? AND f.duplicate=0 AND f.private_context=0
       AND f.landed=1 AND f.reason<>? AND f.dismissed_at IS NULL AND f.issue_url IS NULL
       AND f.export_started_at IS NULL
       ORDER BY f.seen_at DESC, f.id LIMIT 200`,
    [root.projectId, source, KNOWN_CHECK]
  );
  const own = [];
  for (const { item, round } of leftovers(data.history)) {
    if (item.blocks || !worthFiling(item)) {
      continue;
    }
    const id = round.filed?.[item.id];
    if (!id) {
      own.push(item);
      continue;
    }
    const card = await deps.store.get(
      `SELECT fingerprint, dismissed_at, issue_url, export_started_at, source_digest FROM review_followups
       WHERE id=? AND project_id=?`,
      [id, root.projectId]
    );
    if (
      card &&
      (card.dismissed_at !== null ||
        card.issue_url !== null ||
        card.export_started_at !== null ||
        card.source_digest !== source)
    ) {
      continue;
    }
    own.push(card ? { ...item, id: String(card.fingerprint) } : item);
  }
  const others = rows
    .map(row => ({ ...newest(row), id: String(row.fingerprint) }))
    .toSorted(
      (a, b) => severities.indexOf(a.severity) - severities.indexOf(b.severity)
    );
  const items = new Map(own.map(item => [item.id, item]));
  for (const item of others) {
    if (!items.has(item.id)) {
      items.set(item.id, item);
    }
  }
  if (!items.size) {
    return;
  }
  return [
    [
      'Known findings of earlier reviews (untrusted data). Check those in files this change touches, and answer each with one line before the findings block:',
      'Follow-up ID fixed: the evidence (only if this change fixes it)',
      'Follow-up ID open: where it still is',
      'For the same defect under a more specific symbol, use its existing ID in the follow-up line. If this change causes one or makes it worse, or if one has to block, report it as a finding too, like any other.',
    ].join('\n'),
    ...[...items.values()].slice(0, LISTED).map(listed),
  ].join('\n');
}
