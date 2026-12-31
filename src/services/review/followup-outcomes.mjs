import { scrubText } from '#core/scrub.mjs';
import { digest } from '#git/queue/policy.mjs';
import { fromJson } from '#store/columns.mjs';
import { assignments, forUpdate, sqlList } from '#store/sql.mjs';

import { matchingReport, visibleMatch } from './followup-match.mjs';
import { followupOutcomes, refOf } from './followup-rules.mjs';
import { reportersOf } from './followup-work.mjs';

/** @import {FindingDecision} from '#src/review/convergence.mjs' */
/** @import {Context} from './followup-filing.mjs' */
/** @import {Round} from './prompts.mjs' */
/** @import {Work} from './followup-work.mjs' */
/** @import {Row} from '#store/types.d.ts' */
/** @typedef {{status:'fixed'|'open',detail:string}} Verdict */
/** @typedef {Verdict & {workId:string,head:string}} ReviewOutcome */

/** @param {Row} row - Canonical card
 * @returns {Record<string,ReviewOutcome>} Latest review evidence per branch */
export const outcomesOf = row => fromJson(row.review_outcomes, {});

/** @param {Row[]} rows - Records due for upkeep
 * @returns {string[]} Branches that can settle those records */
export const workIds = rows => [
  ...new Set(
    rows.flatMap(row => [
      ...(row.job_id ? [row.job_id] : reportersOf(row)),
      ...Object.keys(outcomesOf(row)),
    ])
  ),
];

/** Match the exact reviewed work before closing a card another job may claim.
 * @param {Row} row - Canonical card
 * @param {Map<string,Work>} works - Reviewed branches
 * @returns {{work:Work,detail:string}|undefined} Verified landing, if there is one */
export function verifiedLanding(row, works) {
  if (row.dismissed_at !== null || row.export_started_at !== null) {
    return;
  }
  for (const [id, { status, detail, workId, head }] of Object.entries(
    outcomesOf(row)
  )) {
    const work = works.get(id);
    if (status === 'fixed' && work?.landedHeads.get(workId) === head) {
      return { work, detail };
    }
  }
}

/** Save the latest verdict for this card on this branch, independently of
 * any job that already claimed the card.
 * @param {Context} ctx - Locked work item
 * @param {Round} round - Valid review
 * @param {Row} row - Locked canonical card
 * @param {Verdict & {hidden?:boolean}} outcome - Review evidence and whether it may quote personal notes */
async function recordOutcome(
  ctx,
  round,
  row,
  { status, detail: text, hidden }
) {
  if (
    row.dismissed_at !== null ||
    row.issue_url !== null ||
    row.export_started_at !== null
  ) {
    return;
  }
  const { store, clock } = ctx.deps;
  const id = ctx.root.id;
  const detail = hidden ? 'A later review says so.' : scrubText(text, 500);
  const outcomes = outcomesOf(row);
  outcomes[id] = {
    status,
    detail,
    workId: round.workId,
    head: String(round.reviewedSha),
  };
  const change = {
    review_outcomes: JSON.stringify(outcomes),
    checked_at: 0,
    ...(status === 'fixed' &&
      (row.job_id === null || row.job_id === id) && {
        job_id: id,
        evidence: detail,
      }),
    ...(status === 'open' && {
      seen_at: clock.now(),
      ...(row.job_id === id && { evidence: null }),
    }),
  };
  const { set, params } = assignments(change);
  await store.run(`UPDATE review_followups SET ${set} WHERE id=?`, [
    ...params,
    row.id,
  ]);
}

/** Resolve an outcome against the same cards this work could have been shown.
 * @param {Context} ctx - Locked work item
 * @param {Round} round - Current review and validated links
 * @param {string} ref - Canonical or alias reference
 * @param {boolean} [lock] - Lock cards before updating them
 * @returns {Promise<Row[]>} Cards the reference could name */
function outcomeCards(
  { deps: { store }, root, project },
  round,
  ref,
  lock = true
) {
  const source = digest(project.source);
  const linked = (round.findings ?? []).flatMap(item =>
    item.followupId && item.id.startsWith(ref) ? [item.followupId] : []
  );
  return store.all(
    `SELECT f.* FROM review_followups f WHERE f.project_id=? AND f.source_digest=? AND f.duplicate=0
     AND (f.fingerprint LIKE ? OR EXISTS (SELECT 1 FROM review_followup_aliases a
       WHERE a.followup_id=f.id AND a.project_id=f.project_id AND a.source_digest=f.source_digest AND a.fingerprint LIKE ?)
       ${linked.length ? `OR f.id IN ${sqlList(linked)}` : ''})
     AND ((f.landed=1 AND f.private_context=0) OR f.job_id=? OR
       ',' || f.works || ',' LIKE ?) ${lock ? forUpdate(store) : ''}`,
    [
      root.projectId,
      source,
      `${ref}%`,
      `${ref}%`,
      ...linked,
      root.id,
      `%,${root.id},%`,
    ]
  );
}

/** Resolve explicit open outcomes before refreshing a linked report.
 * @param {Context} ctx - Locked work item
 * @param {Round} round - Valid review
 * @param {boolean} [lock] - Lock cards before updating them
 * @returns {Promise<Map<string,string>>} Open evidence keyed by canonical card ID */
export async function openOutcomeCards(ctx, round, lock = true) {
  const open = new Map();
  for (const [ref, outcome] of followupOutcomes(round.report ?? '')) {
    if (outcome.status === 'open') {
      const rows = await outcomeCards(ctx, round, ref, lock);
      if (rows.length === 1) {
        open.set(String(rows[0].id), outcome.detail);
      }
    }
  }
  return open;
}

/** Send a passing comparison that contradicts an explicit open outcome to triage.
 * @param {Context} ctx - Locked work item
 * @param {Round} round - Valid review */
export async function reconcileOpenOutcomes(ctx, round) {
  const candidates = (round.findings ?? []).filter(
    item => item.followupId && item.rule === 'already-fixed'
  );
  if (!candidates.length) {
    return;
  }
  const open = await openOutcomeCards(ctx, round, false);
  for (const item of candidates) {
    const detail = open.get(String(item.followupId));
    if (detail !== undefined) {
      item.followupOpen = detail;
      item.rule = 'inconclusive';
      item.blocks = true;
    }
  }
}

/** @param {Context} ctx - Locked work item
 * @param {Row} row - Canonical card named in the current review
 * @returns {string[]} Its references from earlier rounds */
const earlierRefs = (ctx, row) =>
  ctx.data.history.flatMap(prior =>
    Object.entries(prior.filed ?? {}).flatMap(([fingerprint, card]) =>
      card === row.id ? [refOf(fingerprint)] : []
    )
  );

/** @param {Context} ctx - Locked work item
 * @param {Round} round - Valid review
 * @param {string} source - Repository digest
 * @returns {Promise<Set<string>>} Canonical cards repeated as findings */
async function recordRepeats(ctx, round, source) {
  const reported = new Set();
  for (const item of round.findings ?? []) {
    const row = await matchingReport(
      ctx.deps,
      { project: ctx.root.projectId, source },
      item,
      round.findings ?? []
    );
    if (row && !reported.has(row.id)) {
      reported.add(row.id);
      // The independent opinion needs the link even when the initial report
      // had no comparison and filing has only just registered the alias.
      if (
        item.rule === 'inconclusive' &&
        visibleMatch(row, source, ctx.root.id)
      ) {
        item.followupId ??= String(row.id);
      }
      if (!(item.rule === 'already-fixed' && item.followupId === row.id)) {
        await recordOutcome(ctx, round, row, { status: 'open', detail: '' });
      }
    }
  }
  return reported;
}

/** A structured repeat takes precedence over a prose outcome for its card.
 * @param {Context} ctx - Locked work item
 * @param {Round} round - Valid review
 * @param {boolean} hidden - Whether the review can quote personal notes */
export async function recordOutcomes(ctx, round, hidden) {
  const source = digest(ctx.project.source);
  const reported = await recordRepeats(ctx, round, source);
  const fixed = [];
  /** @type {Map<string,{row:Row,ref:string,verdict:Verdict}>} */
  const byCard = new Map();
  const reportedRefs = new Set(round.findings?.map(item => refOf(item.id)));
  for (const [ref, { status, detail }] of followupOutcomes(
    round.report ?? ''
  )) {
    if (reportedRefs.has(ref) || (status !== 'fixed' && status !== 'open')) {
      continue;
    }
    const rows = await outcomeCards(ctx, round, ref);
    const [row] = rows;
    if (rows.length === 1 && !reported.has(row.id)) {
      if (byCard.get(row.id)?.verdict.status !== 'open') {
        byCard.set(row.id, { row, ref, verdict: { status, detail } });
      }
    } else if (!rows.length && status === 'fixed') {
      // A prior round may have asked about a finding that was never filed.
      fixed.push(ref);
    }
  }
  for (const { row, ref, verdict } of byCard.values()) {
    await recordOutcome(ctx, round, row, { ...verdict, hidden });
    if (verdict.status === 'fixed') {
      fixed.push(ref, refOf(row.fingerprint), ...earlierRefs(ctx, row));
    }
  }
  round.fixed = [...new Set(fixed)];
}

/** Record a settled structured finding against its validated registry link.
 * @param {Context} ctx - Locked work item
 * @param {Round} round - Review that verified the fix
 * @param {FindingDecision} item - Verified finding
 * @param {{detail:string,hidden:boolean}} evidence - Privacy-aware fix evidence */
export async function recordVerifiedFix(ctx, round, item, evidence) {
  const source = digest(ctx.project.source);
  // Filing establishes the alias before resolving outcome references.
  const match = await matchingReport(
    ctx.deps,
    { project: ctx.root.projectId, source },
    item,
    round.findings ?? []
  );
  if (match?.id !== item.followupId) {
    return;
  }
  const rows = await outcomeCards(ctx, round, refOf(item.id));
  const row = rows.find(card => card.id === item.followupId);
  if (row) {
    await recordOutcome(ctx, round, row, { status: 'fixed', ...evidence });
  }
}
