import { notFound } from '#core/errors.mjs';
import { digest } from '#git/queue/policy.mjs';
import { parseRemote, repoWebUrl } from '#git/remote.mjs';
import { fromJson } from '#store/columns.mjs';
import { inProjects, whereClause } from '#store/sql.mjs';

import { createAuditService } from '../audit.mjs';
import { scrubActor } from '../logs/redaction.mjs';
import { groupedRows } from './followup-groups.mjs';
import { followupText, makeCleanUp, makeQueueJob } from './followup-jobs.mjs';
import { audiences, decisionFor, openCondition } from './followup-rules.mjs';
import { makeTick } from './followup-upkeep.mjs';

/** @import { GroupQuery } from './followup-groups.mjs' */

export { followupText };

/** @import {ProjectsService,QueueService,ServiceDeps,SettingsService} from '../types.d.ts' */
/** @import {Audience} from './followup-rules.mjs' */
/** @import {Finding} from '#src/review/contract.mjs' */
/** @import {Row} from '#store/types.d.ts' */

/** @param {Row} row - Saved record */
const isOpen = row =>
  row.dismissed_at === null && row.job_id === null && row.issue_url === null;

/** @param {Row} row - Saved record */
const record = row => ({
  id: String(row.id),
  fingerprint: String(row.fingerprint),
  projectId: String(row.project_id),
  project: String(row.project_name),
  workId: String(row.work_id),
  reviewId: String(row.review_id),
  finding: /** @type {Finding} */ (fromJson(row.finding, {})),
  rule: String(row.reason),
  createdAt: Number(row.created_at),
  seenAt: Number(row.seen_at),
  reports: Number(row.reports),
  tries: Number(row.tries),
  question: /** @type {string|null} */ (row.question),
  evidence: /** @type {string|null} */ (row.evidence),
  needsPerson: isOpen(row)
    ? decisionFor(fromJson(row.finding, {}), row.question)
    : null,
  dismissedAt: row.dismissed_at === null ? null : Number(row.dismissed_at),
  fileUrl: fileUrl(row),
  workTitle: row.work_title,
  dismissedBy: row.dismissed_by,
  dismissalReason: row.dismissal_reason,
  jobId: row.job_id,
  sourceDigest: String(row.source_digest),
  issueUrl: row.issue_url === null ? null : String(row.issue_url),
  privateContext: Boolean(row.private_context),
});

/** @param {Row} row - Finding and its current project source */
function fileUrl(row) {
  const source = String(row.source);
  if (row.source_kind !== 'git' || digest(source) !== row.source_digest) {
    return null;
  }
  const repo = parseRemote(source);
  if (!repo) {
    return null;
  }
  const location = /** @type {Finding} */ (fromJson(row.finding, {})).location;
  const path = location.file.split('/').map(encodeURIComponent).join('/');
  // GitHub's address works on GitLab and Gitea too.
  return `${repoWebUrl(repo)}/blob/${row.head}/${path}#L${location.line}`;
}

/** @typedef {ReturnType<typeof record>} Followup */
/** @typedef {{projects:readonly string[]|null,private?:boolean}} Scope */
const select = `SELECT f.*, j.title AS work_title, p.name AS project_name, p.source AS source, p.source_kind AS source_kind FROM review_followups f
  JOIN projects p ON p.id=f.project_id LEFT JOIN jobs j ON j.id=f.work_id AND j.project_id=f.project_id`;

/** @param {Scope} scope - Authorized visibility */
const scoped = scope => [
  inProjects('f.project_id', scope.projects),
  !scope.private && /** @type {const} */ (['f.private_context=0']),
];

/** @param {ServiceDeps} deps - Services
 * @param {Scope} scope - Authorized visibility
 * @param {Audience} [audience] - Part of the list, everything but known checks by default
 * @returns {ReturnType<typeof scoped>} Conditions on the records shown */
const listed = ({ store }, scope, audience) => [
  ...scoped(scope),
  [audiences(store)[audience ?? 'all']],
];

/**
 * Counts the open follow-ups a scope can see, by who acts on them.
 *
 * @param {ServiceDeps} deps - Services
 * @returns {(scope: Scope) => Promise<{person: number, agents: number}>} The counter
 */
const makeCounts = deps => async scope => {
  const { where, params } = whereClause([
    ...listed(deps, scope),
    [openCondition],
  ]);
  const row = await deps.store.get(
    `SELECT COUNT(*) AS total, SUM(CASE WHEN ${audiences(deps.store).person} THEN 1 ELSE 0 END) AS person
     FROM review_followups f ${where}`,
    params
  );
  const person = Number(row?.person ?? 0);
  return { person, agents: Number(row?.total ?? 0) - person };
};

/** @param {ServiceDeps} deps - Services */
const makeChecks =
  deps =>
  /** Count the failed checks no reviewed change caused.
   * @param {Scope} scope - Authorized visibility
   * @returns {Promise<Map<string,number>>} Open ones by project */
  async scope => {
    const { where, params } = whereClause([
      ...listed(deps, scope, 'checks'),
      [openCondition],
    ]);
    const rows = await deps.store.all(
      `SELECT f.project_id, COUNT(*) AS total FROM review_followups f ${where} GROUP BY f.project_id`,
      params
    );
    return new Map(
      rows.map(row => [String(row.project_id), Number(row.total)])
    );
  };

/** @param {ServiceDeps} deps - Services
 * @param {(scope: Scope, id: string) => Promise<unknown>} get - Scoped reader */
const exportClaims = (deps, get) => ({
  /** Only the first caller can create an issue, including across daemons.
   * @param {Scope} scope - Authorized visibility
   * @param {string} id - Finding record */
  async beginExport(scope, id) {
    await get(scope, id);
    const claim = await deps.store.run(
      'UPDATE review_followups SET export_started_at=? WHERE id=? AND export_started_at IS NULL AND issue_url IS NULL',
      [deps.clock.now(), id]
    );
    return claim.changes === 1;
  },
  /** @param {string} id - Export explicitly rejected by the host */
  async rejectExport(id) {
    await deps.store.run(
      'UPDATE review_followups SET export_started_at=NULL WHERE id=? AND issue_url IS NULL',
      [id]
    );
  },
});

/** @param {ServiceDeps} deps - Services */
const makeGroups =
  deps =>
  /** @param {Scope} scope - Authorized visibility
   * @param {GroupQuery} options - Group page */
  async (scope, options) => {
    const result = await groupedRows(
      deps.store,
      whereClause(listed(deps, scope, options.for)),
      options
    );
    return {
      ...result,
      items: result.items.map(row => ({
        ...record(row),
        groupId: row.group_id,
        matches: Boolean(row.matches),
        recurrence: Number(row.recurrence),
        selection: row.label?.split(','),
      })),
    };
  };

/** @typedef {ServiceDeps & {projects:ProjectsService,settings:SettingsService}} Deps */

/** @param {Deps} deps - Services
 * @param {QueueService} queue - Job queue */
export const createFollowupsService = (deps, queue) => {
  /** @param {Scope} scope - Authorized visibility
   * @param {string} id - Finding record */
  const get = async (scope, id) => {
    const { where, params } = whereClause([...scoped(scope), ['f.id=?', id]]);
    const row = await deps.store.get(`${select} ${where}`, params);
    if (!row) {
      throw notFound('Follow-up not found');
    }
    return record(row);
  };
  /** @param {Scope} scope - Authorized visibility
   * @param {string} condition - Records wanted
   * @param {string[]} values - Its parameters */
  const find = async (scope, condition, values) => {
    const { where, params } = whereClause([
      ...scoped(scope),
      [condition, ...values],
    ]);
    const rows = await deps.store.all(`${select} ${where}`, params);
    return rows.map(record);
  };
  const counts = makeCounts(deps);
  const cleanUps = makeCleanUp(deps, queue.enqueue, find);
  return {
    get,
    counts,
    checks: makeChecks(deps),
    groups: makeGroups(deps),
    queueJob: makeQueueJob(deps, queue.enqueue, get),
    cleanUp: cleanUps.cleanUp,
    cleanUps: cleanUps.cleanUps,
    tick: makeTick(deps, cleanUps, counts),
    ...exportClaims(deps, get),
    list: makeList(deps),
    update: makeUpdate(deps, get),
  };
};

/** @param {ServiceDeps} deps - Services */
const makeList =
  deps =>
  /** @param {Scope} scope - Authorized visibility
   * @param {{for?:Audience,dismissed?:boolean,after?:string,limit:number}} options - Page selection */
  async (scope, options) => {
    const { where, params } = whereClause([
      ...listed(deps, scope, options.for),
      !options.dismissed && [openCondition],
      options.after && ['f.id>?', options.after],
    ]);
    const rows = await deps.store.all(
      `${select} ${where} ORDER BY f.id LIMIT ?`,
      [...params, options.limit + 1]
    );
    return {
      items: rows.slice(0, options.limit).map(record),
      next: rows.length > options.limit ? rows[options.limit - 1].id : null,
    };
  };

/** @param {ServiceDeps} deps - Services
 * @param {(scope:Scope,id:string)=>Promise<Followup>} get - Scoped lookup */
const makeUpdate =
  (deps, get) =>
  /** @param {Scope} scope - Authorized visibility
   * @param {string} id - Finding record
   * @param {string} actor - Authenticated principal
   * @param {{issueUrl?:string,reason?:string}} [options] - Publication or dismissal */
  (scope, id, actor, { issueUrl, reason } = {}) =>
    deps.tx.run(async () => {
      const item = await get(scope, id);
      await deps.store.run(
        issueUrl
          ? 'UPDATE review_followups SET issue_url=COALESCE(issue_url,?) WHERE id=?'
          : 'UPDATE review_followups SET dismissed_at=?, dismissed_by=?, dismissal_reason=? WHERE id=? AND dismissed_at IS NULL',
        issueUrl
          ? [issueUrl, id]
          : [deps.clock.now(), scrubActor(actor), reason ?? null, id]
      );
      await createAuditService(deps).record({
        actor,
        via: 'api',
        action: issueUrl ? 'followup.export' : 'followup.dismiss',
        target: id,
        data: { issueUrl },
      });
      await deps.tx.append(
        'job.updated',
        { kind: 'job', id: item.workId },
        { projectId: item.projectId }
      );
      return get(scope, id);
    });
