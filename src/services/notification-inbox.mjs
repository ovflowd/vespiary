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
import {
  chatAccountNotices,
  removedAccountNotices,
  upgradeRemovalNotice,
} from './notification-chat-notices.mjs';
import { retained } from './notification-groups.mjs';
import { alertNotices, recoveries, webNotices } from './notification-posts.mjs';
import {
  item,
  fleet,
  accountNotices,
  approvalsInDmNotice,
  storeNotices,
  termsNotices,
  tokenNotices,
} from './notification-sources.mjs';
import { tokenLandingNotices } from './token-landings.mjs';

/** @import {Services} from './types.d.ts' */
/** @import {Item, Scope} from './notification-sources.mjs' */
/** @import { Approval, Person } from './types.d.ts' */
/** @import { ApprovalScope } from './approval-decision.mjs' */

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
 * @returns {Promise<Item[]>} Current inbox
 */
export const derive = async (s, scope, now) => {
  const { projectIds } = scope;
  const limit = 1000;
  const [approvals, requests, jobs, finished] = await Promise.all([
    collect(before =>
      s.approvals.list({ projectIds, state: 'pending', limit, before })
    ),
    allows(scope, 'request') || !scope.person ? requestRows(s, scope) : [],
    collect(before => s.jobs.notices({ projectIds, before })),
    s.jobs.notices({ projectIds, finished: true }),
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
        // Somebody else's private chat: nobody but they can open it.
        r.dm ? '/requests' : `/requests/${r.id}`,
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
  await otherSources(s, scope, now, rows);
  return retained(
    rows.toSorted((a, b) => b.at - a.at),
    now
  );
};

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
  // The number of failures stays out of the key: it drops as old events are
  // pruned, and a dismissed notice would come back. A retry starts the attempts
  // over, so its failures need the number of retries.
  const occurrence =
    job.id + job.state + job.attempts + (job.retries ? `r${job.retries}` : '');
  return {
    ...item(
      done ? 'activity' : 'job',
      occurrence,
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
 * @param {Approval} approval - Pending approval
 * @param {ApprovalScope} scope - Its projects
 * @param {Scope['person']} person - Whose inbox, if a person's
 * @returns {boolean} Whether that person may answer it neither way
 */
const isHidden = (approval, scope, person) =>
  Boolean(person) &&
  [true, false].every(
    approve =>
      !mayDecide(/** @type {Person} */ (person), approval, scope, { approve })
  );

/**
 * Their projects. Only what a person may answer depends on the jobs that the
 * options of a decision name, so for anybody else nothing looks at those.
 *
 * @param {Services} s - Live sources
 * @param {Approval[]} approvals - Pending approvals
 * @param {Scope['person']} person - Whose inbox, if a person's
 * @returns {Promise<Map<string, ApprovalScope>>} By approval id
 */
const placesOf = async (s, approvals, person) => {
  if (person) {
    return s.approvals.scopesOf(approvals);
  }
  const projects = await s.approvals.projectsOf(approvals);
  return new Map(
    approvals.map(({ id }) => [
      id,
      { project: projects.get(id) ?? null, targets: new Map() },
    ])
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
  const open = approvals.filter(({ expiresAt }) => expiresAt > now);
  const places = await placesOf(s, open, scope.person);
  for (const approval of open) {
    const place = /** @type {ApprovalScope} */ (places.get(approval.id));
    const { project } = place;
    if (
      isHidden(approval, place, scope.person) ||
      !allows(scope, 'approval', project)
    ) {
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
      await upgradeRemovalNotice(s, now, rows);
    }
  }
  await alertNotices(s, now, rows, { recovered, scope });
  if (scope.person) {
    await ownGitNotices(s, scope.person.id, now, rows);
  }
  if (scope.recipientId) {
    await webNotices(s, scope.recipientId, rows, recovered);
    await tokenNotices(s, scope.recipientId, now, rows);
    await chatAccountNotices(s, scope.recipientId, now, rows);
    await removedAccountNotices(s, scope.recipientId, now, rows);
    await tokenLandingNotices(s, scope.recipientId, now, rows);
  }
};

/** @param {Services} s - Live sources
 * @param {string[]|null} projectIds - Read scope
 * @param {Item[]} rows - Inbox */
async function ciNotices(s, projectIds, rows) {
  const incidents = await s.ci.red(projectIds, true);
  for (const incident of incidents) {
    const { project, name, branch, since, at, url, detail, reason, steps } =
      incident;
    const from = since ? ` since ${since.slice(0, 12)}` : '';
    const notice = item('ci', incident.notice ?? project + since, [
      `CI red on ${branch}${from}: ${detail}`,
      [name, reason].filter(Boolean).join(' · '),
      at,
      `/projects?ci=${encodeURIComponent(project)}`,
      'critical',
    ]);
    notice.projectId = project;
    const sha = incident.fixable ? incident.sha : undefined;
    notice.ci = { project, name, sha, url, steps };
    if (reason && url) {
      // Vespiary built this address itself, so chat may link it.
      notice.change = [url];
    }
    rows.push(notice);
  }
}
