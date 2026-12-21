import { hash } from 'node:crypto';

import { notFound } from '#core/errors.mjs';
import { digest } from '#git/queue-policy.mjs';
import { parseRemote, repoWebUrl } from '#git/remote.mjs';
import { describe } from '#src/review/convergence.mjs';

import { createAuditService } from '../audit.mjs';
import { fromJson, inProjects, whereClause } from '../utils.mjs';

/** @import {Context} from './autopilot.mjs' */
/** @import {ServiceDeps} from '../types.d.ts' */
/** @import {Round} from './prompts.mjs' */
/** @import {Finding} from '#src/review/contract.mjs' */
/** @import {Row} from '#store/types.d.ts' */

/** Preserve the first sighting and any owner disposition across later rounds.
 * @param {Context} ctx - Locked work item
 * @param {Round} round - Effective review
 * @param {boolean} [triaged] - Owner-approved release exception */
export async function fileFollowups(
  { deps, root, project },
  round,
  triaged = false
) {
  const personal = await deps.store.get(
    'SELECT 1 FROM job_personal_context WHERE job_id=? LIMIT 1',
    [root.id]
  );
  const ids = new Set(round.followUpIds ?? []);
  for (const item of round.findings ?? []) {
    if (item.blocks && !triaged) {
      continue;
    }
    const id = hash('sha256', JSON.stringify([root.id, item.id]));
    await deps.store.run(
      `INSERT INTO review_followups (id, project_id, work_id, review_id, head, source_digest, fingerprint, finding, reason, created_at, private_context)
       VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT (work_id,fingerprint) DO NOTHING`,
      [
        id,
        root.projectId,
        root.id,
        round.reviewId,
        String(round.head),
        digest(project.source),
        item.id,
        JSON.stringify(item),
        item.blocks ? 'triaged-release' : item.rule,
        deps.clock.now(),
        Number(Boolean(personal)),
      ]
    );
    ids.add(id);
  }
  round.followUpIds = [...ids];
}

/** @param {Row} row - Saved sighting */
const record = row => ({
  id: String(row.id),
  projectId: String(row.project_id),
  project: String(row.project_name),
  workId: String(row.work_id),
  reviewId: String(row.review_id),
  finding: /** @type {Finding} */ (fromJson(row.finding, {})),
  rule: String(row.reason),
  createdAt: Number(row.created_at),
  dismissedAt: row.dismissed_at === null ? null : Number(row.dismissed_at),
  fileUrl: fileUrl(row),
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
  const separator = repo.host === 'github.com' ? '' : '-/';
  return `${repoWebUrl(repo)}/${separator}blob/${row.head}/${path}#L${location.line}`;
}

/** @typedef {ReturnType<typeof record>} Followup */
/** @typedef {{projects:readonly string[]|null,private?:boolean}} Scope */
const select = `SELECT f.*, p.name AS project_name, p.source AS source, p.source_kind AS source_kind FROM review_followups f
  JOIN projects p ON p.id=f.project_id`;

/** @param {Scope} scope - Authorized visibility */
const scoped = scope => [
  inProjects('f.project_id', scope.projects),
  !scope.private && /** @type {const} */ (['f.private_context=0']),
];

/** @param {ServiceDeps} deps - Services */
export const createFollowupsService = deps => {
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
  return {
    get,
    /** @param {Scope} scope - Same visibility as the open follow-ups list */
    async count(scope) {
      const { where, params } = whereClause([
        ...scoped(scope),
        ['f.dismissed_at IS NULL'],
      ]);
      const row = await deps.store.get(
        `SELECT COUNT(*) AS total FROM review_followups f ${where}`,
        params
      );
      return Number(row?.total ?? 0);
    },
    /** @param {Scope} scope - Authorized visibility
     * @param {{dismissed?:boolean,after?:string,limit:number}} options - Page selection */
    async list(scope, options) {
      const { where, params } = whereClause([
        ...scoped(scope),
        !options.dismissed && ['f.dismissed_at IS NULL'],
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
    },
    /** @param {Scope} scope - Authorized visibility
     * @param {string} id - Finding record
     * @param {string} actor - Authenticated principal
     * @param {string} [issueUrl] - Issue URL after host publication */
    async update(scope, id, actor, issueUrl) {
      return deps.tx.run(async () => {
        await get(scope, id);
        await deps.store.run(
          'UPDATE review_followups SET dismissed_at=COALESCE(dismissed_at,?), issue_url=COALESCE(issue_url,?) WHERE id=?',
          [issueUrl ? null : deps.clock.now(), issueUrl ?? null, id]
        );
        await createAuditService(deps).record({
          actor,
          via: 'api',
          action: issueUrl ? 'followup.export' : 'followup.dismiss',
          target: id,
          data: { issueUrl },
        });
        return get(scope, id);
      });
    },
  };
};

/** @param {Followup} item - Registered finding */
export const followupText = item =>
  [
    describe(item.finding),
    `Work item ${item.workId}, review ${item.reviewId}`,
    `Policy rule: ${item.rule}`,
  ].join('\n\n');
