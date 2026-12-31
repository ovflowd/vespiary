import { conflict } from '#core/errors.mjs';
import { digest } from '#git/queue/policy.mjs';
import { fromJson } from '#store/columns.mjs';
import { forUpdate, sqlList } from '#store/sql.mjs';

import { JOB_PROMPT_MAX } from '../constants.mjs';
import { lockJob } from '../queue/rows.mjs';
import { workBases } from '../work-base.mjs';
import { findingJson } from './followup-rules.mjs';
import { reportersOf, workStates } from './followup-work.mjs';

/** @import {Finding} from '#src/review/contract.mjs' */
/** @import {Actor,Project,ServiceDeps} from '../types.d.ts' */
/** @import {Row} from '#store/types.d.ts' */
/** @import {Followup} from './followups.mjs' */
/** @import {Context} from './followup-filing.mjs' */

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
 * @param {string} lock - Row lock clause when filing
 * @returns {Promise<Row[]>} Same-source cards and the aliases that name them */
function aliasReports(store, { project, source }, refs, lock) {
  return store.all(
    `SELECT f.*,a.fingerprint AS alias_fingerprint FROM review_followup_aliases a JOIN review_followups f ON f.id=a.followup_id
     WHERE a.project_id=? AND a.source_digest=? AND a.fingerprint IN ${sqlList(refs)}
     AND f.project_id=a.project_id AND f.source_digest=a.source_digest
     AND f.duplicate=0${lock}`,
    [project, source, ...refs]
  );
}

/** Look beyond exact fingerprints only for unresolved findings. Serialize
 * filing with claims so two first reports cannot both create a card.
 * @param {ServiceDeps} deps - Transaction
 * @param {{project:string,source:string,registerAlias?:boolean}} scope - Repository and whether to save new aliases
 * @param {Finding} item - New report
 * @param {Finding[]} findings - All findings in this validated review
 * @returns {Promise<Row|undefined>} Original record, if any */
export async function matchingReport(
  { store },
  { project, source, registerAlias = true },
  item,
  findings
) {
  const lock = registerAlias ? forUpdate(store) : '';
  if (registerAlias) {
    await store.get(`SELECT id FROM projects WHERE id=?${lock}`, [project]);
  }
  const exact = await store.get(
    `SELECT * FROM review_followups WHERE project_id=? AND fingerprint=? AND duplicate=0${lock}`,
    [project, item.id]
  );
  if (exact?.source_digest === source) {
    return exact;
  }
  const siblings = findings.filter(other => other.id !== item.id);
  const reserved = new Set(siblings.map(other => other.id));
  const aliases = await aliasReports(
    store,
    { project, source },
    [item.id, ...reserved],
    lock
  );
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
     AND ${json}->>'class'=? AND (${json}->'location')->>'file'=?${lock}`,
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
  const match = matches.length === 1 ? matches[0] : undefined;
  if (match && registerAlias) {
    await store.run(
      `INSERT INTO review_followup_aliases (project_id, source_digest, fingerprint, followup_id)
       VALUES (?,?,?,?) ON CONFLICT (project_id, source_digest, fingerprint)
       DO UPDATE SET followup_id=excluded.followup_id`,
      [project, source, item.id, match.id]
    );
  }
  return match;
}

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

/** @param {Row|undefined} row - Canonical match
 * @param {string} source - Repository digest
 * @param {string} rootId - Work that received the review
 * @returns {row is Row} Whether the card can be linked for verification */
export function visibleMatch(row, source, rootId) {
  return (
    row?.source_digest === source &&
    Number(row.private_context) === 0 &&
    row.dismissed_at === null &&
    row.issue_url === null &&
    row.export_started_at === null &&
    (Number(row.landed) === 1 || reportersOf(row).includes(rootId))
  );
}

/** Link newly discovered aliases for focused verification. Use the same
 * visibility as existing links and leave alias registration to filing.
 * @param {Pick<Context,'deps'|'root'|'project'>} ctx - Locked work
 * @param {Finding[]} findings - Validated report
 * @param {Map<string,string>} links - Known registry links to extend
 */
export async function linkVerificationAliases(
  { deps, root, project },
  findings,
  links
) {
  const source = digest(project.source);
  for (const item of findings) {
    if (!item.comparison || links.has(item.id)) {
      continue;
    }
    const row = await matchingReport(
      deps,
      { project: root.projectId, source, registerAlias: false },
      item,
      findings
    );
    if (visibleMatch(row, source, root.id)) {
      links.set(item.id, String(row.id));
    }
  }
}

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
 * @param {Followup[]} items - New cases
 * @param {Targets} targets - Where their work belongs
 * @param {{prompt:string,actor:Actor|undefined}} options - Their instructions, and who may add to a waiting job of theirs
 * @returns {Promise<{joined?:string,parentId?:string,dependsOn?:string[],deferFrom?:string}>} Job to reuse or continue */
export async function continueFix(deps, items, targets, { prompt, actor }) {
  const compatible = await pendingFixes(deps, items, targets);
  if (compatible.size > 1) {
    throw conflict(
      'These findings have different continuation sources. Queue them separately.'
    );
  }
  const [id] = compatible.keys();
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
