import { z } from 'zod';

import { conflict } from '#core/errors.mjs';
import { alternateProjectClient } from '#src/githosts/project-api.mjs';
import {
  deliverNativePull,
  matchesPull,
  pullBody,
  pullTitle,
  readNativePull,
} from '#src/githosts/pull-delivery.mjs';

import { githubRepository } from './github-repository.mjs';
import { effectivePolicy, deliveryFor } from './policy.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { Job, Project } from '#services/types.d.ts' */

/** @typedef {Awaited<ReturnType<typeof githubRepository>>['get']} Request */

/** @typedef {Job & {jobChecks?:string[][],leftOut?:string[]}} CompletingJob */

/** Why work whose gate was short gets no pull request. */
export const SHORT_CHECKS_ONLY =
  'Branch pushed, but Vespiary opens no pull request for it. The job ran only the shorter checks for jobs (mergeQueue.jobChecks). Land it through the merge queue, or run the job again.';

const file = z.object({
  filename: z.string(),
  previous_filename: z.string().optional(),
  changes: z.int().nonnegative(),
});
const pull = z
  .object({
    number: z.int().positive(),
    state: z.enum(['open', 'closed']),
    merged_at: z.string().nullable(),
    head: z.object({ sha: z.string(), ref: z.string() }),
    base: z.object({ ref: z.string() }),
  })
  .transform(row => ({
    number: row.number,
    branch: row.head.ref,
    base: row.base.ref,
    head: row.head.sha,
    state: row.merged_at ? /** @type {const} */ ('merged') : row.state,
  }));

/**
 * Apply explicit host metadata only to the new PR.
 * @param {Request} request - Repository API
 * @param {number} number - PR number
 * @param {Settings['gitPolicy']['pullRequest']} options - Project settings
 * @param {string[]} paths - Changed paths
 */
const configure = async (request, number, options, paths) => {
  const { labels, assignees } = options;
  if (labels.length || assignees.length) {
    await request(`/issues/${number}`, 'PATCH', {
      ...(labels.length ? { labels } : {}),
      ...(assignees.length ? { assignees } : {}),
    });
  }
  const reviewers = new Set(options.reviewers);
  for (const required of options.requiredReviewers) {
    if (paths.some(path => path.startsWith(required.path))) {
      for (const person of required.reviewers) {
        reviewers.add(person);
      }
    }
  }
  if (reviewers.size) {
    await request(`/pulls/${number}/requested_reviewers`, 'POST', {
      reviewers: [...reviewers],
    });
  }
};

/**
 * Refuse incomplete host comparisons before evaluating path rules.
 * @param {Request} get - Host API
 * @param {ReturnType<typeof effectivePolicy>} policy - Effective policy
 * @param {Job} job - Completing job
 * @param {{base:string,commit:string}} target - Head and base
 * @returns {Promise<string[] | null>}
 * Null if the change cannot be evaluated against delivery rules.
 */
const selectDelivery = async (get, policy, job, { base, commit }) => {
  const diff = await get(
    `/compare/${encodeURIComponent(base)}...${commit}?per_page=1`
  );
  const files = z.array(file).max(299).parse(diff.files);
  const paths = files.flatMap(f =>
    f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]
  );
  const choice = deliveryFor(policy, {
    kind: job.kind,
    labels: job.labels,
    lines: files.reduce((sum, f) => sum + f.changes, 0),
    paths,
    target: base,
    approved: false,
    requester: ['owner', 'cli'].includes(job.createdBy) ? 'owner' : 'agent',
  });
  if (choice.action === 'branch') {
    return null;
  }
  if (choice.action === 'merge-queue') {
    throw conflict('Use the merge queue to enroll reviewed jobs');
  }
  return paths;
};

/**
 * Include closed PRs so retries cannot reopen a declined delivery.
 * @param {Request} get - Host API
 * @param {string} path - Repository
 * @param {string} branch - Job head
 * @param {string} base - Target branch
 * @returns {Promise<{ number: number; branch: string; base: string; head: string; state: 'open' | 'closed' | 'merged'; } | null>}
 * The matching PR in any state, or null if the host has no match.
 */
const previousPull = async (get, path, branch, base) => {
  const [owner] = path.split('/');
  const existing = await get(
    `/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}&base=${encodeURIComponent(base)}`
  );
  return (
    z
      .array(pull)
      .parse(existing)
      .find(row => matchesPull(row, branch, base)) ?? null
  );
};

/**
 * Open at most one PR per job head. A later push updates the same host branch.
 * @param {Parameters<typeof githubRepository>[0]} ctx - Primary
 * @param {CompletingJob} job - Completing job
 * @param {string} branch - Published ref
 * @param {string} commit - Verified tip
 * @returns {Promise<{ number: number; branch: string; base: string; head: string; state: 'open' | 'closed' | 'merged'; } | { native: 'github' | 'gitlab' | 'gitea'; number: number; branch: string; base: string; head?: string | null; state: 'open' | 'closed' | 'merged'; } | null>}
 * The existing or newly opened PR, or null when delivery is disabled.
 */
const openPull = async (ctx, job, branch, commit) => {
  const defaults = await ctx.services.settings.get('gitPolicy');
  const project = await ctx.services.projects.get(job.projectId);
  const policy = effectivePolicy(defaults, project.providerOverrides);
  if (policy.delivery === 'branch') {
    return null;
  }
  // The delivery was changed while the job ran. A pull request can be merged on
  // the host, where nobody runs the other checks.
  if ((job.jobChecks || job.leftOut) && policy.delivery !== 'merge-queue') {
    throw conflict(SHORT_CHECKS_ONLY);
  }
  const receipt = await ctx.services.kv.get(
    'git-created',
    JSON.stringify([project.id, project.source, branch])
  );
  // It names the first push. Both hosts compare the tip with this commit.
  if (!receipt) {
    throw conflict('Unverified delivery branch');
  }
  const result = await hostPull(ctx, { job, project, branch, commit, policy });
  if (result?.state === 'merged' && result.head !== commit) {
    throw conflict('The pull request was merged before this commit');
  }
  return result;
};

/**
 * Find or open the pull request with the project's kind of host.
 * @param {Parameters<typeof githubRepository>[0]} ctx - Primary
 * @param {Parameters<typeof openGitHubPull>[1]} input - Job with a verified publication receipt
 * @returns {Promise<{ number: number; branch: string; base: string; head: string; state: 'open' | 'closed' | 'merged'; } | { native: 'github' | 'gitlab' | 'gitea'; number: number; branch: string; base: string; head?: string | null; state: 'open' | 'closed' | 'merged'; } | null>}
 * A host result with its native kind where the host exposes one.
 */
const hostPull = async (ctx, input) => {
  const { job, project, branch, commit, policy } = input;
  const native = await alternateProjectClient(ctx, project);
  if (native) {
    if (policy.delivery !== 'pull-request') {
      throw conflict('Select pull-request delivery for this host');
    }
    const { publicUrl } = await ctx.services.settings.get('instance');
    const opened = await deliverNativePull(native, {
      job,
      project,
      branch,
      commit,
      options: policy.pullRequest,
      publicUrl,
    });
    return { ...opened, native: native.kind };
  }
  return openGitHubPull(ctx, input);
};

/**
 * Remember an open pull request, to follow it and to know that its branch has one.
 * @param {Parameters<typeof githubRepository>[0]} ctx - Primary
 * @param {{job:CompletingJob,project:Project,branch:string,commit:string}} work - What it delivers
 * @param {{number:number,base:string,native?:string}} result - Pull request on the host
 * @returns {Promise<void>}
 */
const recordPull = (ctx, { job, project, branch, commit }, result) =>
  ctx.services.kv.set('git-pulls', job.id, {
    source: project.source,
    project: project.id,
    branch,
    commit,
    number: result.number,
    base: result.base,
    ...(result.native ? { native: result.native } : {}),
  });

/**
 * Apply GitHub-specific policy and configuration before opening a PR.
 * @param {Parameters<typeof githubRepository>[0]} ctx - Primary
 * @param {{job:Job,project:Project,branch:string,commit:string,policy:ReturnType<typeof effectivePolicy>}} input - Job with a verified publication receipt
 * @returns {Promise<{ number: number; branch: string; base: string; head: string; state: 'open' | 'closed' | 'merged'; } | null>}
 * The existing or created GitHub PR, or null when policy blocks delivery.
 */
const openGitHubPull = async (
  ctx,
  { job, project, branch, commit, policy }
) => {
  const { get, repo } = await githubRepository(ctx, project, true);
  const options = policy.pullRequest;
  const base = options.base ?? project.defaultBranch;
  if (!base) {
    throw conflict('Configure the pull request base');
  }
  const head = await get(`/branches/${encodeURIComponent(branch)}`);
  if (head.commit.sha !== commit) {
    throw conflict('Delivery tip changed');
  }
  const paths = await selectDelivery(get, policy, job, { base, commit });
  if (!paths) {
    return null;
  }
  const previous = await previousPull(get, repo.path, branch, base);
  if (previous) {
    return previous;
  }
  const message = z.string().parse(head.commit.commit.message);
  const { publicUrl } = await ctx.services.settings.get('instance');
  const body = pullBody(options.template, job, message, publicUrl);
  const response = await get('/pulls', 'POST', {
    title: pullTitle(message),
    body,
    head: branch,
    base,
    draft: options.draft,
  });
  const created = pull.parse(response);
  if (!matchesPull(created, branch, base)) {
    throw conflict('Git host returned a pull request for a different branch');
  }
  // It stays open if the host then refuses a reviewer.
  await recordPull(ctx, { job, project, branch, commit }, created);
  await configure(get, created.number, options, paths);
  return created;
};

/**
 * Follow only PRs returned directly by the host.
 * @param {Parameters<typeof githubRepository>[0]} ctx - Primary
 * @param {CompletingJob} job - Completing job
 * @param {string} branch - Published ref
 * @param {string} commit - Verified tip
 * @returns {Promise<{number:number,state:'open'|'closed'|'merged',mergedHead?:string}|null>}
 * The host's PR number, state and merged head when available.
 */
export const deliver = async (ctx, job, branch, commit) => {
  const result = await openPull(ctx, job, branch, commit);
  if (result?.state === 'open') {
    const project = await ctx.services.projects.get(job.projectId);
    await recordPull(ctx, { job, project, branch, commit }, result);
  }
  return result
    ? {
        number: result.number,
        state: result.state,
        ...(result.state === 'merged' &&
          result.head && { mergedHead: result.head }),
      }
    : null;
};

/**
 * Refresh the job badge even when GitHub removed the merged branch.
 * @param {Parameters<typeof githubRepository>[0]} ctx - Leader
 */
export const refreshPulls = async ctx => {
  if (!ctx.isLeader()) {
    return;
  }
  const { kv, projects, jobs, eventsLog } = ctx.services;
  const ids = await kv.keys('git-pulls');
  /** @type {(() => Promise<unknown>)[]} */
  const branchReads = [];
  // Every review round has a record of the one pull request.
  const announced = new Set();
  for (const id of ids) {
    try {
      const record = await kv.get('git-pulls', id);
      const project = await projects.get(record.project);
      if (project.source !== record.source) {
        continue;
      }
      const current = await currentPullState(ctx, project, record, branchReads);
      if (!current || current.state === 'open') {
        continue;
      }
      const { state, head } = current;
      const changed = await jobs.recordPullState(id, record.number, {
        state,
        head,
      });
      if (changed) {
        const pullId = `${project.id}#${record.number}`;
        if (!announced.has(pullId)) {
          await eventsLog.append('alert', {
            subject: { kind: 'job', id },
            data: {
              kind: 'job',
              jobId: id,
              level: state === 'merged' ? 'info' : 'warn',
              text: `Job ${id} PR #${record.number} ${state}`,
            },
          });
          announced.add(pullId);
        }
        await eventsLog.endAlerts(
          { kind: 'review.autopilot', workId: id, status: 'approved' },
          `Pull request ${state}`
        );
      }
      await kv.compareAndSet('git-pulls', id, record, undefined);
    } catch {
      ctx.log.warn({ jobId: id }, 'Could not refresh job pull request');
    }
  }
  // A missing branch ends the approvals of its work, unless a merge is on
  // record. So this waits until every merge is.
  for (const read of branchReads) {
    await read().catch(() => null);
  }
};

/**
 * Return final status only for the same repository and source branch.
 * @param {Parameters<typeof githubRepository>[0]} ctx - Primary
 * @param {Project} project - Saved source
 * @param {{branch:string,base?:string,number:number,native?:string}} record - Verified delivery
 * @param {(() => Promise<unknown>)[]} branchReads - Gets the check of the source branch
 * @returns {Promise<{state:'open'|'closed'|'merged',head?:string|null}|null>} Host snapshot
 */
const currentPullState = async (ctx, project, record, branchReads) => {
  let current;
  if (record.native) {
    const client = await alternateProjectClient(ctx, project);
    if (!client || client.kind !== record.native) {
      return null;
    }
    current = await readNativePull(client, record.number);
  } else {
    const { get } = await githubRepository(ctx, project, true);
    const response = await get(`/pulls/${record.number}`);
    current = pull.parse(response);
    branchReads.push(() =>
      get(`/branches/${encodeURIComponent(record.branch)}`)
    );
  }
  return matchesPull(current, record.branch, record.base) &&
    current.number === record.number
    ? current
    : null;
};
