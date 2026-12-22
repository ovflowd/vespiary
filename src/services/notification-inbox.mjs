import { recipientsFor } from '#access/index.mjs';
import { gitHostNotices } from '#src/githosts/notices.mjs';

import { DECISION_KIND } from './constants.mjs';
import { mayChoose, STALE_DECISION_MS } from './decision-input.mjs';
import { retained } from './notification-groups.mjs';
import { alertNotices, recoveries, webNotices } from './notification-posts.mjs';
import {
  item,
  fleet,
  accountNotices,
  storeNotices,
  termsNotices,
} from './notification-sources.mjs';

/** @import {Services} from './types.d.ts' */
/** @import {Item, Scope} from './notification-sources.mjs' */

/**
 * Walk source cursors with a hard work limit even if the source keeps growing.
 * @template {{id:string}} T
 * @param {(before?:string)=>Promise<T[]>} fetch - Fetch up to 1000
 * @returns {Promise<T[]>} Rows in source order
 */
const collect = async fetch => {
  const rows = [];
  let before;
  for (let i = 0; i < 10; i += 1) {
    const page = await fetch(before);
    rows.push(...page);
    if (page.length < 1000) {
      break;
    }
    before = page.at(-1)?.id;
  }
  return rows;
};

/**
 * Apply visibility before merging, ordering or counting.
 * @param {Services} s - Live sources
 * @param {Scope} scope - Caller
 * @param {number} now - Clock
 * @returns {Promise<Item[]>} Current inbox
 */
export const derive = async (s, scope, now) => {
  const { projectIds, personId } = scope;
  const limit = 1000;
  const [approvals, requests, jobs, finished] = await Promise.all([
    collect(before =>
      s.approvals.list({ projectIds, state: 'pending', limit, before })
    ),
    allows(scope, 'request') || !scope.person
      ? collect(before => s.requests.notices({ personId, before }))
      : [],
    collect(before => s.jobs.notices({ projectIds, before })),
    s.jobs.notices({ projectIds, finished: true }),
  ]);
  const rows = await approvalItems(s, scope, approvals, now);
  const known = await s.projects.list();
  const projects = new Map(known.map(project => [project.id, project]));
  for (const r of requests) {
    rows.push({
      ...item('request', r.id, [
        r.title,
        'Waiting for a reply',
        r.createdAt,
        `/requests/${r.id}`,
      ]),
      personId: r.personId,
      personName: r.personName,
    });
  }
  for (const j of [...jobs, ...finished]) {
    const project = projects.get(j.projectId);
    if (!allows(scope, j.state === 'succeeded' ? 'activity' : 'job', project)) {
      continue;
    }
    const done = j.state === 'succeeded';
    const severity = done || j.held ? 'info' : 'warning';
    rows.push({
      ...item(
        done ? 'activity' : 'job',
        j.id + j.state + j.attempts,
        [
          j.title,
          j.origin ? `${j.state} · Sub-job of ${j.origin}` : j.state,
          j.at,
          `/jobs/${j.id}`,
          j.state === 'failed' ? 'critical' : severity,
        ],
        'job'
      ),
      activity: done ? 'finished' : undefined,
      projectId: project?.id,
      projectName: project?.name,
    });
  }
  await ciNotices(s, projectIds, rows);
  await otherSources(s, scope, now, rows);
  return retained(
    rows.toSorted((a, b) => b.at - a.at),
    now
  );
};

/**
 * Check a derived notification against the same grant used at delivery.
 * @param {Scope} scope - Inbox identity and query scope
 * @param {string} kind - Notification kind
 * @param {{id:string,name:string}|null} [project] - Source project
 */
const allows = (scope, kind, project) =>
  !scope.person ||
  recipientsFor(
    {
      permission: `notifications.receive:${kind}`,
      resource: project
        ? { scope: 'project', ...project }
        : { scope: 'system' },
    },
    [scope.person]
  ).length > 0;

/**
 * @param {Services} s - Live sources
 * @param {Scope} scope - Inbox identity
 * @param {Awaited<ReturnType<Services['approvals']['list']>>} approvals - Pending approvals
 * @param {number} now - Snapshot time
 */
const approvalItems = async (s, scope, approvals, now) => {
  /** @type {Item[]} */
  const rows = [];
  for (const approval of approvals) {
    if (approval.expiresAt <= now) {
      continue;
    }
    if (
      approval.kind === DECISION_KIND &&
      scope.person &&
      !mayChoose(scope.person)
    ) {
      continue;
    }
    const project = await s.approvals.projectOf(approval);
    if (!allows(scope, 'approval', project)) {
      continue;
    }
    rows.push({
      ...item('approval', approval.id, [
        approval.summary,
        approval.kind === DECISION_KIND &&
        approval.createdAt <= now - STALE_DECISION_MS
          ? 'Decision overdue'
          : approval.kind,
        approval.createdAt,
        `/approvals?ref=${encodeURIComponent(approval.ref)}`,
        'warning',
        approval.ref,
      ]),
      projectId: project?.id,
      projectName: project?.name,
      ...(scope.admin && {
        requestedBy: approval.requestedBy,
        requesterPersonId: approval.requesterPersonId,
      }),
    });
  }
  return rows;
};

/**
 * Keep unrestricted fleet data and per-recipient deliveries separate.
 * @param {Services} s - Live sources
 * @param {Scope} scope - Caller
 * @param {number} now - Snapshot time
 * @param {Item[]} rows - Scoped inbox
 */
const otherSources = async (s, scope, now, rows) => {
  const recovered = recoveries(s);
  if (scope.projectIds === null && allows(scope, 'node')) {
    if (scope.admin && scope.mayReview !== false) {
      if (allows(scope, 'terms')) {
        await termsNotices(s, now, rows);
      }
      if (allows(scope, 'account')) {
        await gitHostNotices(s, now, rows);
      }
    }
    await fleet(s, now, rows);
    await accountNotices(s, now, rows);
    await storeNotices(s, scope, now, rows);
  }
  await alertNotices(s, now, rows, { recovered, scope });
  if (scope.recipientId) {
    await webNotices(s, scope.recipientId, rows, recovered);
  }
};

/** @param {Services} s - Live sources
 * @param {string[]|null} projectIds - Read scope
 * @param {Item[]} rows - Inbox */
async function ciNotices(s, projectIds, rows) {
  const incidents = await s.ci.red(projectIds, true);
  for (const incident of incidents) {
    const { project, name, branch, since, sha, at, url, detail } = incident;
    const notice = item('ci', project + since, [
      `CI red on ${branch} since ${since.slice(0, 12)}: ${detail}`,
      name,
      at,
      `/projects?ci=${encodeURIComponent(project)}`,
      'critical',
    ]);
    notice.projectId = project;
    notice.ci = { project, name, sha, url };
    rows.push(notice);
  }
}
