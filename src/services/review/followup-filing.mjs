import { hash } from 'node:crypto';

import { cutText } from '#core/text.mjs';
import { digest } from '#git/queue/policy.mjs';
import { fromJson } from '#store/columns.mjs';
import { assignments, sqlList } from '#store/sql.mjs';

import { toJob } from '../job-model.mjs';
import { matchingReport } from './followup-match.mjs';
import {
  openOutcomeCards,
  recordOutcomes,
  recordVerifiedFix,
} from './followup-outcomes.mjs';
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

/** Only link public records on the same source, visible on this branch.
 * @param {Context} ctx - Locked work
 * @param {string[]} ids - Validated fingerprints
 * @returns {Promise<Map<string,string>>} Visible follow-ups by fingerprint */
export async function tracked({ deps, root, project }, ids) {
  if (!ids.length) {
    return new Map();
  }
  const rows = await deps.store.all(
    `SELECT f.id,f.fingerprint,a.fingerprint AS alias_fingerprint FROM review_followups f
     LEFT JOIN review_followup_aliases a ON a.followup_id=f.id
       AND a.project_id=f.project_id AND a.source_digest=f.source_digest
       AND a.fingerprint IN ${sqlList(ids)}
       AND NOT EXISTS (SELECT 1 FROM review_followups exact WHERE exact.project_id=f.project_id
         AND exact.source_digest=f.source_digest AND exact.fingerprint=a.fingerprint AND exact.duplicate=0)
     WHERE f.project_id=? AND f.source_digest=?
     AND f.duplicate=0 AND f.private_context=0
     AND f.dismissed_at IS NULL AND f.issue_url IS NULL AND f.export_started_at IS NULL
     AND (f.landed=1 OR ',' || f.works || ',' LIKE ?)
     AND (f.fingerprint IN ${sqlList(ids)} OR a.fingerprint IS NOT NULL)`,
    [...ids, root.projectId, digest(project.source), `%,${root.id},%`, ...ids]
  );
  const requested = new Set(ids);
  const links = new Map();
  for (const reports of Map.groupBy(rows, row => row.id).values()) {
    const [{ id, fingerprint, alias_fingerprint: alias }] = reports;
    if (requested.has(fingerprint)) {
      links.set(String(fingerprint), String(id));
    } else if (reports.length === 1 && alias) {
      // When siblings name the same card, filing only trusts the exact match.
      links.set(String(alias), String(id));
    }
  }
  return links;
}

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

/** @param {Context} ctx - Locked work item
 * @param {...string} jobs - Additional jobs that supplied evidence
 * @returns {Promise<boolean>} Whether its reports may quote personal notes */
async function readsPersonal({ deps, root }, ...jobs) {
  const ids = [root.id, ...jobs];
  const row = await deps.store.get(
    `SELECT 1 FROM job_personal_context WHERE job_id IN ${sqlList(ids)} LIMIT 1`,
    ids
  );
  return Boolean(row);
}

/** One record per project, class and place. A new report updates it, whichever
 * work item it comes from. A person's dismissal stays unless the new report is
 * more severe. Something the daemon closed by itself opens again.
 * @param {Context} ctx - Locked work item
 * @param {Round} round - Review that reported it
 * @param {FindingDecision} item - Finding
 * @param {{rule:string,hidden:boolean}} options - Why it is filed, and whether the review is private
 * @returns {Promise<string>} The record's id */
async function report({ deps, root, project }, round, item, { rule, hidden }) {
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
    reason: rule === 'tracked-follow-up' && saved ? saved.reason : rule,
    private_context: Number(hidden),
    seen_at: clock.now(),
    // Reviewers call a defect out of scope when the target has it too.
    landed: Number(
      item.rule === 'predates-change' ||
        (item.rule === 'out-of-scope' && !item.comparison)
    ),
  };
  if (!saved) {
    // A validated review can distinguish an alias from its former card.
    await store.run(
      'DELETE FROM review_followup_aliases WHERE project_id=? AND source_digest=? AND fingerprint=?',
      [root.projectId, source, item.id]
    );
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
 * @param {FindingDecision[]} items - Findings that belong on a list
 * @param {boolean} [refresh] - A current report, before any acceptance */
async function file(ctx, round, items, refresh = false) {
  if (!items.length) {
    return;
  }
  const hidden = await readsPersonal(ctx, round.reviewId);
  for (const item of items) {
    const own = item.class === 'failing-check' ? KNOWN_CHECK : item.rule;
    let rule = own;
    if (item.blocks) {
      rule = refresh ? 'tracked-follow-up' : TRIAGED;
    }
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
  ([
    'already-fixed',
    'not-reproduced',
    'tracked-follow-up',
    'predates-change',
  ].includes(item.rule) ||
    item.origin === 'out-of-scope' ||
    item.followupId !== undefined ||
    item.class === 'failing-check');

/** @param {FindingDecision} item - Finding outside the loop
 * @returns {boolean} Whether the registry records it immediately */
const fileOutside = item =>
  outsideLoop(item) && (item.class === 'failing-check' || worthFiling(item));

/** File what this loop will not touch: defects outside its scope, and failed
 * checks its change did not cause. The rest waits, since a later round can
 * still fix it.
 * @param {Context} ctx - Locked work item
 * @param {Round} round - Effective review */
export async function fileRound(ctx, round) {
  await fileSettled(ctx, round, round.findings ?? []);
  const hidden = await readsPersonal(ctx, round.reviewId);
  await recordOutcomes(ctx, round, hidden);
}

/** Refresh linked records and file settled findings outside the fix loop.
 * @param {Context} ctx - Locked work item
 * @param {Round} round - Effective review
 * @param {FindingDecision[]} items - Newly considered findings */
export async function fileSettled(ctx, round, items) {
  const fixed = items.filter(
    item => item.followupId && item.rule === 'already-fixed'
  );
  if (fixed.length) {
    const jobs = round.triage
      ? [round.reviewId, round.triage.jobId]
      : [round.reviewId];
    const hidden = await readsPersonal(ctx, ...jobs);
    for (const item of fixed) {
      const answer = round.triage?.answers?.find(entry => entry.id === item.id);
      const detail =
        answer?.justification ??
        `Focused reproduction passed on the reviewed head: ${item.comparison?.head.output ?? ''}`;
      await recordVerifiedFix(ctx, round, item, { detail, hidden });
    }
  }
  /** @type {Set<string>|undefined} */
  let open;
  if (items.some(item => item.blocks && item.followupId)) {
    open = await openOutcomeCards(ctx, round);
  }
  const updates = items.filter(item => {
    if (['already-fixed', 'not-reproduced'].includes(item.rule)) {
      return false;
    }
    if (item.blocks) {
      return (
        item.followupId && !round.filed?.[item.id] && open?.has(item.followupId)
      );
    }
    return (
      outsideLoop(item) &&
      (item.followupId || item.class === 'failing-check' || worthFiling(item))
    );
  });
  await file(ctx, round, updates, true);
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
 * work, including eligible findings from the approving review itself.
 * @param {ServiceDeps & {projects:ProjectsService}} deps - Completion
 * @param {Row} work - Approved job
 * @param {Round} [fresh] - Validated findings from the approving review */
export async function fileAfterLoop(deps, work, fresh) {
  let root = work;
  if (work.review_root) {
    const row = await deps.store.get('SELECT * FROM jobs WHERE id=?', [
      work.review_root,
    ]);
    root = row ?? work;
  }
  /** @type {Series} */
  const data = fromJson(root.review_data, {});
  if (!data.history?.length && !fresh?.findings?.length) {
    return;
  }
  const project = await deps.projects.get(root.project_id, { idOnly: true });
  const ctx = { deps, root: toJob(root), project, data };
  const history = data.history ?? [];
  if (fresh) {
    await file(ctx, fresh, (fresh.findings ?? []).filter(fileOutside));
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
