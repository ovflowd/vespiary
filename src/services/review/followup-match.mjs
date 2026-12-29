import { conflict } from '#core/errors.mjs';
import { fromJson } from '#store/columns.mjs';
import { forUpdate } from '#store/sql.mjs';

import { JOB_PROMPT_MAX } from '../constants.mjs';
import { lockJob } from '../queue/rows.mjs';
import { findingJson } from './followup-rules.mjs';
import { workStates } from './followup-work.mjs';

/** @import {Finding} from '#src/review/contract.mjs' */
/** @import {ServiceDeps} from '../types.d.ts' */
/** @import {Row} from '#store/types.d.ts' */
/** @import {Followup} from './followups.mjs' */

/** @param {Finding} finding - Review report
 * @returns {string} Enclosing function, without a reviewer's field suffix */
const enclosing = finding =>
  (finding.location.symbol ?? '').split('.')[0].trim();

/** A common function is enough to share a branch, but not a disposition.
 * @param {Finding} a - Existing report
 * @param {Finding} b - New report
 * @returns {boolean} Whether the reports concern the same code */
function overlaps(a, b) {
  return (
    a.location.file === b.location.file &&
    a.location.component === b.location.component &&
    Boolean(enclosing(a)) &&
    enclosing(a) === enclosing(b)
  );
}

/** @param {string} text - Review evidence
 * @returns {string} Text without incidental formatting */
const normalized = text =>
  text.replaceAll('`', '').trim().replaceAll(/\s+/g, ' ').replace(/[.]$/, '');

/** @param {Finding} a - Existing report
 * @param {Finding} b - New report
 * @returns {boolean} Whether the reports describe the same defect */
function sameProblem(a, b) {
  if (!overlaps(a, b)) {
    return false;
  }
  const suggestion = normalized(a.suggestion) === normalized(b.suggestion);
  // A test path alone can cover several different failures.
  const reproduction = Boolean(
    a.reproduction &&
    b.reproduction &&
    /\s/.test(a.reproduction.trim()) &&
    normalized(a.reproduction) === normalized(b.reproduction)
  );
  return suggestion && reproduction;
}

/** Look beyond exact fingerprints only for unresolved findings. Serialize
 * filing with claims so two first reports cannot both create a card.
 * @param {ServiceDeps} deps - Transaction
 * @param {string} project - Project id
 * @param {string} source - Repository digest
 * @param {Finding} item - New report
 * @returns {Promise<Row|undefined>} Original record, if any */
export async function matchingReport({ store }, project, source, item) {
  await store.get(`SELECT id FROM projects WHERE id=?${forUpdate(store)}`, [
    project,
  ]);
  const exact = await store.get(
    `SELECT * FROM review_followups WHERE project_id=? AND fingerprint=? AND duplicate=0${forUpdate(store)}`,
    [project, item.id]
  );
  if (exact) {
    return exact;
  }
  const alias = await store.get(
    `SELECT f.* FROM review_followups f JOIN review_followup_aliases a ON a.followup_id=f.id
     WHERE a.project_id=? AND a.fingerprint=? AND f.project_id=a.project_id AND f.duplicate=0${forUpdate(store)}`,
    [project, item.id]
  );
  if (alias || item.class === 'failing-check') {
    return alias;
  }
  const json = findingJson(store);
  const rows = await store.all(
    `SELECT f.* FROM review_followups f WHERE f.project_id=? AND f.source_digest=?
     AND f.duplicate=0 AND f.dismissed_at IS NULL AND f.issue_url IS NULL AND f.export_started_at IS NULL
     AND ${json}->>'class'=? AND (${json}->'location')->>'file'=?
     ORDER BY CASE WHEN job_id IS NULL THEN 1 ELSE 0 END, created_at, id${forUpdate(store)}`,
    [project, source, item.class, item.location.file]
  );
  const matches = rows.filter(row =>
    sameProblem(fromJson(row.finding, {}), item)
  );
  if (matches.length === 1) {
    const [match] = matches;
    await store.run(
      'INSERT INTO review_followup_aliases (project_id, fingerprint, followup_id) VALUES (?,?,?) ON CONFLICT DO NOTHING',
      [project, item.id, match.id]
    );
    return match;
  }
}

/** @param {ServiceDeps} deps - Transaction
 * @param {Followup[]} items - Newly selected cases
 * @returns {Promise<Set<string|undefined>>} Latest compatible source for each case */
async function pendingFixes(deps, items) {
  const rows = await deps.store.all(
    `SELECT f.job_id,f.finding,f.source_digest,f.private_context FROM review_followups f
     JOIN jobs j ON j.id=f.job_id AND j.project_id=f.project_id
     WHERE f.project_id=? AND f.dismissed_at IS NULL AND f.issue_url IS NULL AND f.duplicate=0
     AND j.kind='agent' AND j.mode='rw' AND j.followup_fix=1 ORDER BY j.created_at DESC,j.id DESC`,
    [items[0].projectId]
  );
  const ids = [...new Set(rows.map(row => String(row.job_id)))];
  const states = await workStates(deps, ids);
  const active = rows.flatMap(row => {
    const work = states.get(row.job_id);
    return work?.state === 'active' && !work.dismissed
      ? [
          {
            jobId: String(row.job_id),
            sourceDigest: row.source_digest,
            privateContext: Boolean(row.private_context),
            prior: fromJson(row.finding, {}),
          },
        ]
      : [];
  });
  return new Set(
    items.map(
      item =>
        active.find(
          row =>
            item.sourceDigest === row.sourceDigest &&
            item.privateContext === row.privateContext &&
            overlaps(row.prior, item.finding)
        )?.jobId
    )
  );
}

/** Only an unstarted follow-up job can take more instructions. Otherwise
 * use the queue's ordinary continuation checks and the latest review round.
 * @param {ServiceDeps} deps - Transaction
 * @param {Followup[]} items - New cases
 * @param {string} prompt - Their instructions
 * @param {boolean} append - Direct request without an enqueue hook
 * @returns {Promise<{joined?:string,parentId?:string,dependsOn?:string[],deferFrom?:string}>} Job to reuse or continue */
export async function continueFix(deps, items, prompt, append) {
  const compatible = await pendingFixes(deps, items);
  if (compatible.size > 1) {
    throw conflict(
      'These findings have different continuation sources. Queue them separately.'
    );
  }
  const [id] = compatible;
  if (!id) {
    return {};
  }
  const root = await lockJob(deps, id);
  if (
    append &&
    root.state === 'queued' &&
    !root.attempts &&
    Number(root.followup_fix) === 1
  ) {
    const combined = `${root.prompt}\n\nAlso address the following on this branch. Include outcomes for both lists.\n\n${prompt}`;
    if (combined.length > JOB_PROMPT_MAX) {
      throw conflict(
        'The fix job is full. Wait for it to finish and try again.'
      );
    }
    await deps.store.run('UPDATE jobs SET prompt=?,updated_at=? WHERE id=?', [
      combined,
      Math.max(deps.clock.now(), Number(root.updated_at) + 1),
      id,
    ]);
    await deps.tx.append(
      'job.updated',
      { kind: 'job', id },
      { projectId: root.project_id }
    );
    return { joined: id };
  }
  return continuation(deps, root);
}

/** @param {ServiceDeps} deps - Queue
 * @param {Row} root - Existing fix
 * @returns {Promise<{parentId:string,dependsOn:string[],deferFrom?:string}>} Branch source and scheduling dependency */
async function continuation(deps, root) {
  const id = root.id;
  const parentId = fromJson(root.review_data, {}).workId ?? id;
  const parent = await lockJob(deps, parentId);
  if (
    parent.project_id !== root.project_id ||
    (parentId !== id && parent.review_root !== id) ||
    parent.mode !== 'rw' ||
    (!parent.branch && !fromJson(parent.metadata, {}).commit)
  ) {
    throw conflict(
      'A fix for this function has no branch yet. Wait for it to start and try again.'
    );
  }
  return {
    parentId,
    dependsOn: parent.state === 'succeeded' ? [] : [parentId],
    ...(parent.state !== 'succeeded' && { deferFrom: id }),
  };
}
