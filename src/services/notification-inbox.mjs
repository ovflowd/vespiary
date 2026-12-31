import { can, matchesRoles, recipientsFor } from '#access/index.mjs';
import { scrubText } from '#core/scrub.mjs';
import { gitHostNotices, ownGitNotices } from '#src/githosts/notices.mjs';
import { senderText } from '#web/lib/actors.mjs';
import { gateFailureSummary } from '#web/lib/gate-failure.mjs';
import { changeOf, isQuoted } from '#web/lib/landing-change.mjs';

import { mayDecide } from './approval-decision.mjs';
import { DECISION_KIND } from './constants.mjs';
import {
  DECISION_OVERDUE,
  isChecksProposal,
  STALE_DECISION_MS,
} from './decision-input.mjs';
import { changeNotice } from './landing-notice.mjs';
import { retained } from './notification-groups.mjs';
import { alertNotices, recoveries, webNotices } from './notification-posts.mjs';
import {
  item,
  itemKey,
  fleet,
  accountNotices,
  approvalsInDmNotice,
  storeNotices,
  termsNotices,
  tokenNotices,
} from './notification-sources.mjs';

/** @import {Services} from './types.d.ts' */
/** @import {Item, Scope} from './notification-sources.mjs' */
/** @import { Approval } from './types.d.ts' */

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
 * Requests someone other than their writer has to answer.
 * @param {Services} s - Live sources
 * @param {Scope} scope - Caller
 * @returns {Promise<Awaited<ReturnType<Services['requests']['notices']>>>} The
 * open requests
 */
const requestRows = (s, { personId, recipientId, person, admin }) => {
  const viewerId = recipientId ?? person?.id;
  // `admin` covers more people than the owners who read private chats.
  const owner = person ? matchesRoles(person, ['owner']) : admin;
  const dmReader = owner ? undefined : (viewerId ?? null);

  return collect(before =>
    s.requests.notices({ personId, viewerId, dmReader, before })
  );
};

/**
 * Apply visibility before merging, ordering or counting.
 * @param {Services} s - Live sources
 * @param {Scope} scope - Caller
 * @param {number} now - Clock
 * @param {{keep?:ReadonlySet<string>,pending?:Record<string,number>}} retention - Notices retained for a digest
 * @returns {Promise<Item[]>} Current inbox
 */
export const derive = async (s, scope, now, { keep, pending }) => {
  const { projectIds } = scope;
  const limit = 1000;
  const [approvals, requests, jobs, finished] = await Promise.all([
    collect(before =>
      s.approvals.list({ projectIds, state: 'pending', limit, before })
    ),
    allows(scope, 'request') || !scope.person ? requestRows(s, scope) : [],
    collect(before => s.jobs.notices({ projectIds, before })),
    completionNotices(s, projectIds, pending),
  ]);
  const rows = await approvalItems(s, scope, approvals, now);
  const known = await s.projects.list();
  const projects = new Map(known.map(project => [project.id, project]));
  for (const r of requests) {
    // Reopened or handed to a person, a request asks again.
    const id = r.id + (r.revision || '') + (r.late ? 'late' : '');
    rows.push({
      ...item('request', id, [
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
    rows.push({
      ...jobItem(j),
      projectId: project?.id,
      projectName: project?.name,
    });
  }
  await ciNotices(s, projectIds, rows);
  await otherSources(s, scope, now, { rows, keep, pending });
  return retained(
    rows.toSorted((a, b) => b.at - a.at),
    now,
    keep
  );
};

/**
 * Retain queued completions outside the inbox's recent window. Apply the
 * same project scope to both queries and match the original occurrence key.
 * @param {Services} s - Live sources
 * @param {Scope['projectIds']} projectIds - Current project scope
 * @param {Record<string,number>} [pending] - Queued occurrences
 * @returns {ReturnType<Services['jobs']['notices']>} Recent and pending completions
 */
const completionNotices = async (s, projectIds, pending) => {
  const recent = await s.jobs.notices({ projectIds, finished: true });
  const first = Object.values(pending ?? {}).reduce(
    (earliest, at) => Math.min(earliest, at),
    Infinity
  );
  const oldest = recent.at(-1);
  if (!pending || !oldest || recent.length < 50 || first > oldest.at) {
    return recent;
  }
  const ids = new Set(recent.map(job => job.id));
  const candidates = await s.jobs.notices({
    projectIds,
    finished: true,
    finishedRange: { from: first, through: oldest.at },
  });
  return [
    ...recent,
    ...candidates.filter(
      job =>
        !ids.has(job.id) &&
        Object.hasOwn(pending, itemKey('job', jobOccurrence(job)))
    ),
  ];
};

/**
 * The number of failures drops as old events are pruned. A retry starts
 * attempts over, so include the retries in the occurrence instead.
 * @param {Awaited<ReturnType<Services['jobs']['notices']>>[number]} job - Scoped job
 * @returns {string} Stable occurrence identifier
 */
const jobOccurrence = job =>
  job.id + job.state + job.attempts + (job.retries ? `r${job.retries}` : '');

/**
 * @param {Awaited<ReturnType<Services['jobs']['notices']>>[number]} job - Scoped job
 * @returns {Item} Job notification
 */
const jobItem = job => {
  const done = job.state === 'succeeded';
  const failed = job.state === 'failed' || (!done && !job.held && !!job.error);
  const severity = done || job.held ? 'info' : 'warning';
  const reason = (
    (failed && (gateFailureSummary(job) ?? job.error)) ||
    job.state
  ).replaceAll(/\b[0-9a-f]{40}\b/g, sha => sha.slice(0, 7));
  return {
    ...item(
      done ? 'activity' : 'job',
      jobOccurrence(job),
      [
        job.title,
        job.origin ? `${reason} · Sub-job of ${job.origin}` : reason,
        job.at,
        `/jobs/${job.id}`,
        job.state === 'failed' ? 'critical' : severity,
      ],
      'job'
    ),
    state: job.state,
    failure: failed ? { series: job.series, count: job.failures } : undefined,
    activity: done ? 'finished' : undefined,
  };
};

/**
 * Check a derived notification against the same grant used at delivery.
 * @param {Scope} scope - Inbox identity and query scope
 * @param {string} kind - Notification kind
 * @param {{id:string,name:string}|null} [project] - Source project
 * @returns {boolean} Whether this caller receives it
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
 * @param {Approval} approval - Pending approval
 * @param {number} now - Snapshot time
 * @returns {boolean} Whether the decision is overdue.
 */
const isOverdue = (approval, now) =>
  approval.kind === DECISION_KIND &&
  !isChecksProposal(approval) &&
  approval.createdAt <= now - STALE_DECISION_MS;

/**
 * @param {Services} s - Live sources
 * @param {Approval} approval - Pending approval
 * @param {Scope['person']} person - Whose inbox, if a person's
 * @returns {Promise<boolean>} Whether that person may answer it neither way
 */
const isHidden = async (s, approval, person) => {
  if (!person) {
    return false;
  }
  const scope = await s.approvals.scopeOf(approval);
  return [true, false].every(
    approve => !mayDecide(person, approval, scope, { approve })
  );
};

/**
 * Builds the inbox entries of the pending approvals.
 *
 * @param {Services} s - Live sources
 * @param {Scope} scope - Inbox identity
 * @param {Awaited<ReturnType<Services['approvals']['list']>>} approvals - Pending approvals
 * @param {number} now - Snapshot time
 * @returns {Promise<Item[]>} The inbox entries
 */
const approvalItems = async (s, scope, approvals, now) => {
  /** @type {Item[]} */
  const rows = [];
  for (const approval of approvals) {
    if (approval.expiresAt <= now) {
      continue;
    }
    const hidden = await isHidden(s, approval, scope.person);
    if (hidden) {
      continue;
    }
    const project = await s.approvals.projectOf(approval);
    if (!allows(scope, 'approval', project)) {
      continue;
    }
    const change = changeOf(approval);
    rows.push({
      ...item('approval', approval.id, [
        approval.summary,
        isOverdue(approval, now) ? DECISION_OVERDUE : approval.kind,
        approval.createdAt,
        `/approvals?ref=${encodeURIComponent(approval.ref)}`,
        'warning',
        approval.ref,
      ]),
      ...(change !== undefined && { change: changeNotice(change) }),
      ...(isQuoted(approval) && {
        digest:
          'Landing request. Its text from the orchestrator is in Approvals',
      }),
      projectId: project?.id,
      projectName: project?.name,
      ...(scope.admin && {
        requestedBy: approval.requestedBy.includes(' via ')
          ? scrubText(senderText(approval.requestedBy), 200)
          : approval.requestedBy,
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
 * @param {{rows:Item[],keep?:ReadonlySet<string>,pending?:Record<string,number>}} inbox - Scoped inbox and retained keys
 */
const otherSources = async (s, scope, now, { rows, keep, pending }) => {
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
    /** @type {Item[]} */
    const machines = [];
    await fleet(s, now, machines);
    rows.push(...machines.filter(({ kind }) => allows(scope, kind)));
    if (allows(scope, 'account')) {
      await accountNotices(s, now, rows);
    }
    await storeNotices(s, scope, now, rows);
    if (scope.person && can(scope.person, 'instance.owner')) {
      await approvalsInDmNotice(s, now, rows);
    }
  }
  await alertNotices(s, now, rows, { recovered, scope, keep, pending });
  if (scope.person) {
    await ownGitNotices(s, scope.person.id, now, rows);
  }
  if (scope.recipientId) {
    await webNotices(s, scope.recipientId, rows, { recovered, pending });
    await tokenNotices(s, scope.recipientId, now, rows);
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
