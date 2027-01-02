import { conflict } from '#core/errors.mjs';
import { fromJson } from '#store/columns.mjs';
import { forUpdate, sqlList } from '#store/sql.mjs';

import { JOB_PROMPT_MAX } from '../constants.mjs';
import { lockJob } from '../queue/rows.mjs';
import { workBases } from '../work-base.mjs';
import { learnedOf, testKind } from './followup-learned.mjs';
import { findingJson, openCondition } from './followup-rules.mjs';
import { workStates } from './followup-work.mjs';

/** @import {Finding} from '#src/review/contract.mjs' */
/** @import {Actor,Project,ProjectsService,ServiceDeps} from '../types.d.ts' */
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
  if (a.class !== b.class || !overlaps(a, b)) {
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
  const first = a.location.symbol;
  const second = b.location.symbol;
  // Sibling fields need evidence tying both sites to the same defect.
  const places =
    first === second ||
    first.startsWith(`${second}.`) ||
    second.startsWith(`${first}.`) ||
    [first, second].every(symbol =>
      normalized(a.reproduction ?? '')
        .split(/[^\w$.]+/)
        .some(word => word.replace(/[.]$/, '') === symbol)
    );
  return suggestion && reproduction && places;
}

/** @param {ServiceDeps['store']} store - Transaction
 * @param {{project:string,source:string}} scope - Project id and repository digest
 * @param {string[]} refs - Finding fingerprints
 * @returns {Promise<Row[]>} Same-source cards and the aliases that name them */
function aliasReports(store, { project, source }, refs) {
  return store.all(
    `SELECT f.*,a.fingerprint AS alias_fingerprint FROM review_followup_aliases a JOIN review_followups f ON f.id=a.followup_id
     WHERE a.project_id=? AND a.source_digest=? AND a.fingerprint IN ${sqlList(refs)}
     AND f.project_id=a.project_id AND f.source_digest=a.source_digest
     AND f.duplicate=0${forUpdate(store)}`,
    [project, source, ...refs]
  );
}

/** Look beyond exact fingerprints only for unresolved findings. Serialize
 * filing with claims so two first reports cannot both create a card.
 * @param {ServiceDeps} deps - Transaction
 * @param {{project:string,source:string}} scope - Project id and repository digest
 * @param {Finding} item - New report
 * @param {Finding[]} findings - All findings in this validated review
 * @returns {Promise<Row|undefined>} Original record, if any */
export async function matchingReport(
  { store },
  { project, source },
  item,
  findings
) {
  await store.get(`SELECT id FROM projects WHERE id=?${forUpdate(store)}`, [
    project,
  ]);
  const exact = await store.get(
    `SELECT * FROM review_followups WHERE project_id=? AND fingerprint=? AND duplicate=0${forUpdate(store)}`,
    [project, item.id]
  );
  if (exact?.source_digest === source) {
    return exact;
  }
  const siblings = findings.filter(other => other.id !== item.id);
  const reserved = new Set(siblings.map(other => other.id));
  const aliases = await aliasReports(store, { project, source }, [
    item.id,
    ...reserved,
  ]);
  const reservedCards = new Set(
    aliases.filter(row => row.alias_fingerprint !== item.id).map(row => row.id)
  );
  /** @param {Row} row - Potential match
   * @returns {boolean} Whether a sibling finding already names this card */
  const taken = row =>
    reserved.has(row.fingerprint) || reservedCards.has(row.id);
  const alias = aliases.find(row => row.alias_fingerprint === item.id);
  if (alias || exact || item.class === 'failing-check') {
    return alias && !taken(alias) ? alias : exact;
  }
  const json = findingJson(store);
  const rows = await store.all(
    `SELECT f.* FROM review_followups f WHERE f.project_id=? AND f.source_digest=?
     AND f.duplicate=0 AND f.dismissed_at IS NULL AND f.issue_url IS NULL AND f.export_started_at IS NULL
     AND ${json}->>'class'=? AND (${json}->'location')->>'file'=?${forUpdate(store)}`,
    [project, source, item.class, item.location.file]
  );
  const matches = rows.filter(row => {
    const prior = fromJson(row.finding, {});
    return (
      !taken(row) &&
      sameProblem(prior, item) &&
      !siblings.some(other => sameProblem(prior, other))
    );
  });
  if (matches.length === 1) {
    const [match] = matches;
    await store.run(
      `INSERT INTO review_followup_aliases (project_id, source_digest, fingerprint, followup_id)
       VALUES (?,?,?,?) ON CONFLICT (project_id, source_digest, fingerprint)
       DO UPDATE SET followup_id=excluded.followup_id`,
      [project, source, item.id, match.id]
    );
    return match;
  }
}

/** Areas such as `src/services` hold code that changes together.
 * @param {string} file - Repository path
 * @returns {string} The first two path segments. */
const area = file => file.split('/').slice(0, 2).join('/');

/** @param {Finding} a - First to fix
 * @param {Finding} b - Candidate
 * @returns {number} How close they are, 0 for unrelated */
export const closeness = (
  { location: a, class: kind },
  { location: b, class: other }
) =>
  Number(a.file === b.file) * 8 +
  Number(Boolean(a.component) && a.component === b.component) * 4 +
  Number(area(a.file) === area(b.file)) * 2 +
  Number(kind === other);

/** @typedef {{project:Project,bases:Map<string,string>}} Targets Project and the known branches of its work */

/** A fix for another branch is no place for a case, even in the same function.
 * @param {ServiceDeps} deps - Transaction
 * @param {Followup[]} items - Newly selected cases
 * @param {Targets} targets - Where their work belongs
 * @returns {Promise<Map<string|undefined,Followup[]>>} Cases grouped by continuation source */
export async function pendingFixes(deps, items, { project, bases }) {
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
  const targets = await workBases(
    deps,
    project,
    active.map(row => row.jobId)
  );
  return Map.groupBy(
    items,
    item =>
      active.find(
        row =>
          item.sourceDigest === row.sourceDigest &&
          item.privateContext === row.privateContext &&
          targets.get(row.jobId) === bases.get(item.workId) &&
          overlaps(row.prior, item.finding)
      )?.jobId
  );
}

/** Whoever adds to a job shares its private notes and counts as its author, so
 * only the one who queued it may.
 * @param {Row} root - Existing fix
 * @param {Actor} actor - Who adds to it
 * @returns {boolean} Whether they queued it */
function queuedBy(root, { by, personId, tokenId }) {
  const token = fromJson(root.metadata, {}).tokenId;
  if (tokenId || token) {
    return tokenId === token;
  }
  return personId
    ? root.requester_id === personId
    : !root.requester_id && root.created_by === by;
}

/** Only an unstarted follow-up job can take more instructions. Otherwise
 * use the queue's ordinary continuation checks and the latest review round.
 * @param {ServiceDeps} deps - Transaction
 * @param {string|undefined} id - Fix matched under the project choice lock
 * @param {{prompt:string,actor:Actor|undefined}} options - Their instructions, and who may add to a waiting job of theirs
 * @returns {Promise<{joined?:string,parentId?:string,dependsOn?:string[],deferFrom?:string}>} Job to reuse or continue */
export async function continueFix(deps, id, { prompt, actor }) {
  if (!id) {
    return {};
  }
  const root = await lockJob(deps, id);
  if (
    actor &&
    queuedBy(root, actor) &&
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
  const plan = await continuation(deps, root);
  if (!plan) {
    throw conflict(
      'A fix for this function has no branch yet. Wait for it to start and try again.'
    );
  }
  return plan;
}

/** @param {ServiceDeps} deps - Queue
 * @param {Row} root - Existing fix
 * @returns {Promise<{parentId:string,dependsOn:string[],deferFrom?:string}|undefined>} Branch source and scheduling dependency */
export async function continuation(deps, root) {
  const id = root.id;
  const parentId = fromJson(root.review_data, {}).workId ?? id;
  const parent = await lockJob(deps, parentId);
  if (
    parent.project_id !== root.project_id ||
    (parentId !== id && parent.review_root !== id) ||
    parent.mode !== 'rw' ||
    (!parent.branch && !fromJson(parent.metadata, {}).commit)
  ) {
    return;
  }
  return {
    parentId,
    dependsOn: parent.state === 'succeeded' ? [] : [parentId],
    ...(parent.state !== 'succeeded' && { deferFrom: id }),
  };
}

/** Give open records to the job that was queued for them.
 * @param {ServiceDeps} deps - Transaction
 * @param {Followup[]} items - Records
 * @param {string} jobId - Their job */
export async function takeItems({ store }, items, jobId) {
  for (const item of items) {
    const result = await store.run(
      `UPDATE review_followups AS f SET job_id=?, question=NULL, evidence=NULL
       WHERE f.id=? AND f.seen_at=? AND f.private_context=? AND f.source_digest=? AND ${openCondition}`,
      [
        jobId,
        item.id,
        item.seenAt,
        Number(item.privateContext),
        item.sourceDigest,
      ]
    );
    // A report meanwhile may have given it other words, or made it private.
    if (!result.changes) {
      throw conflict('Finding already handled');
    }
  }
}

/** @typedef {ServiceDeps & {projects:ProjectsService}} Deps */
/** @param {Deps} deps - Services
 * @param {Followup[]} items - Open records of one project
 * @returns {Promise<Targets & {required:boolean}>}
 * Their project and known branches. Only a path project without a default
 * branch may go without: there is no branch such a job could go to wrongly. */
export async function targetsOf(deps, items) {
  const project = await deps.projects.get(items[0].projectId);
  const bases = await workBases(
    deps,
    project,
    items.map(item => item.workId)
  );
  // A bug reported outside any job is about the code of the default branch.
  if (project.defaultBranch) {
    bases.set('', project.defaultBranch);
  }
  // Tests are repaired on the branch that showed them.
  if (items.every(testKind)) {
    bases.set('', learnedOf(items[0]).branch);
  }
  const required =
    project.sourceKind === 'git' || Boolean(project.defaultBranch);
  return { project, bases, required };
}
