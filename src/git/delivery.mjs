import { z } from 'zod';

import { conflict } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';

import { githubRepository } from './github-repository.mjs';
import { effectivePolicy, deliveryFor, renderBody } from './policy.mjs';

/** @typedef {Awaited<ReturnType<typeof githubRepository>>['get']} Request */
const file = z.object({
  filename: z.string(),
  previous_filename: z.string().optional(),
  changes: z.int().nonnegative(),
});
const pull = z.object({
  number: z.int().positive(),
  state: z.enum(['open', 'closed']),
  merged_at: z.string().nullable(),
  head: z.object({ sha: z.string() }),
});

/**
 * Apply explicit host metadata only to the new PR.
 * @param {Request} request - Repository API
 * @param {number} number - PR number
 * @param {import('#config/types.d.ts').Settings['gitPolicy']['pullRequest']} options - Project settings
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
 * @param {import('#services/types.d.ts').Job} job - Completing job
 * @param {{base:string,commit:string}} target - Head and base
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
 */
const previousPull = async (get, path, branch) => {
  const [owner] = path.split('/');
  const existing = await get(
    `/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}`
  );
  const found = z.array(pull).parse(existing)[0];
  if (found) {
    return {
      number: found.number,
      state: found.merged_at ? 'merged' : found.state,
    };
  }
  return null;
};

/**
 * Open at most one PR per job head. A later push updates the same host branch.
 * @param {Parameters<typeof githubRepository>[0]} ctx - Primary
 * @param {import('#services/types.d.ts').Job} job - Completing job
 * @param {string} branch - Published ref
 * @param {string} commit - Verified tip
 */
const openPull = async (ctx, job, branch, commit) => {
  const defaults = await ctx.services.settings.get('gitPolicy');
  const project = await ctx.services.projects.get(job.projectId);
  const policy = effectivePolicy(defaults, project.providerOverrides);
  if (policy.delivery === 'branch') {
    return null;
  }
  const receipt = await ctx.services.kv.get(
    'git-created',
    JSON.stringify([project.id, project.source, branch])
  );
  if (receipt?.commit !== commit || receipt.jobId !== job.id) {
    throw conflict('Unverified delivery branch');
  }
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
  const previous = await previousPull(get, repo.path, branch);
  if (previous) {
    return previous;
  }
  const message = z.string().parse(head.commit.commit.message);
  const { publicUrl } = await ctx.services.settings.get('instance');
  const body = renderBody(
    options.template,
    {
      why: job.title,
      job: job.id,
      reviews: 'No verified review rounds at publication.',
      trailers: message
        .split('\n')
        .filter(line => line.startsWith('Assisted-by:'))
        .join('\n'),
    },
    publicUrl
  );
  const response = await get('/pulls', 'POST', {
    title: scrubText(message.split('\n')[0], 100).replaceAll('@', '＠'),
    body,
    head: branch,
    base,
    draft: options.draft,
  });
  const created = pull.parse(response);
  await configure(get, created.number, options, paths);
  return { number: created.number, state: created.state };
};

/**
 * Follow only PRs returned directly by the host.
 * @param {Parameters<typeof githubRepository>[0]} ctx - Primary
 * @param {import('#services/types.d.ts').Job} job - Completing job
 * @param {string} branch - Published ref
 * @param {string} commit - Verified tip
 */
export const deliver = async (ctx, job, branch, commit) => {
  const result = await openPull(ctx, job, branch, commit);
  if (result?.state === 'open') {
    const project = await ctx.services.projects.get(job.projectId);
    await ctx.services.kv.set('git-pulls', job.id, {
      source: project.source,
      project: project.id,
      branch,
      commit,
      number: result.number,
    });
  }
  return result;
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
  for (const id of ids) {
    try {
      const record = await kv.get('git-pulls', id);
      const project = await projects.get(record.project);
      if (project.source !== record.source) {
        continue;
      }
      const { get } = await githubRepository(ctx, project, true);
      // A closed PR retains its head SHA even after the ref disappears.
      await get(`/branches/${encodeURIComponent(record.branch)}`).catch(
        () => null
      );
      const response = await get(`/pulls/${record.number}`);
      const current = pull.parse(response);
      if (
        current.number !== record.number ||
        response.head.ref !== record.branch ||
        current.state === 'open'
      ) {
        continue;
      }
      const state = current.merged_at ? 'merged' : 'closed';
      const changed = await jobs.recordPullState(id, record.number, state);
      if (changed) {
        await eventsLog.append('alert', {
          subject: { kind: 'job', id },
          data: {
            kind: 'job',
            jobId: id,
            level: state === 'merged' ? 'info' : 'warn',
            text: `Job ${id} PR #${record.number} ${state}`,
          },
        });
      }
      await kv.compareAndSet('git-pulls', id, record, undefined);
    } catch {
      ctx.log.warn({ jobId: id }, 'Could not refresh job pull request');
    }
  }
};
