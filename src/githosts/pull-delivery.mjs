import { z } from 'zod';

import { conflict } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { truncate } from '#core/text.mjs';
import { renderBody } from '#git/policy.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { projectClient } from './project-api.mjs' */
/** @import { Job, Project } from '#services/types.d.ts' */
/** @typedef {Awaited<ReturnType<typeof projectClient>>} Client */
/** @typedef {Settings['gitPolicy']['pullRequest']} Options */
/** @typedef {{number:number,branch:string,base:string,head?:string|null,state:'open'|'closed'|'merged'}} Pull */

const labPull = z.object({
  iid: z.int().positive(),
  sha: z.string().nullable(),
  source_branch: z.string(),
  target_branch: z.string(),
  source_project_id: z.int().nullable(),
  target_project_id: z.int(),
  state: z.enum(['opened', 'closed', 'merged', 'locked']),
});
const teaPull = z.object({
  number: z.int().positive(),
  head: z.object({ ref: z.string(), repo_id: z.int() }),
  base: z.object({ ref: z.string(), repo_id: z.int() }),
  state: z.enum(['open', 'closed']),
  merged: z.boolean(),
});

/**
 * Normalize a host pull or merge request, ignoring contributions from forks.
 * @param {Client['kind']} kind - Provider
 * @param {unknown} value - Provider response
 * @returns {Pull|null} Pull request from this repository
 */
const pullOf = (kind, value) => {
  if (kind === 'gitlab') {
    const row = labPull.parse(value);
    if (row.source_project_id !== row.target_project_id) {
      return null;
    }
    const state = row.state === 'opened' ? 'open' : row.state;
    return {
      number: row.iid,
      branch: row.source_branch,
      base: row.target_branch,
      head: row.sha,
      state: state === 'locked' ? 'closed' : state,
    };
  }
  const row = teaPull.parse(value);
  return row.head.repo_id === row.base.repo_id
    ? {
        number: row.number,
        branch: row.head.ref,
        base: row.base.ref,
        state: row.merged ? 'merged' : row.state,
      }
    : null;
};

/**
 * @param {Pull|null} pull - Same-repository request
 * @param {string} branch - Source
 * @param {string|undefined} base - Target, absent on legacy receipts
 * @returns {pull is Pull} Whether both refs match
 */
export const matchesPull = (pull, branch, base) =>
  pull?.branch === branch && (base === undefined || pull.base === base);

/**
 * Avoid reopening a closed request or duplicating a pre-existing one.
 * @param {Client} client - Repository API
 * @param {string} branch - Job branch
 * @param {string} base - Target branch
 * @returns {Promise<Pull|null>} Existing request
 */
const previousPull = async (client, branch, base) => {
  const gitlab = client.kind === 'gitlab';
  const root = gitlab ? '/merge_requests' : '/pulls';
  const pageStarts = new Set();
  for (let page = 1; ; page += 1) {
    const query = new URLSearchParams({
      state: 'all',
      page: String(page),
      [gitlab ? 'per_page' : 'limit']: '50',
    });
    if (gitlab) {
      query.set('source_branch', branch);
      query.set('target_branch', base);
      query.set('scope', 'all');
    }
    const response = await client.request(`${root}?${query}`, 'pulls');
    const rows = z.array(z.unknown()).parse(response.body);
    const firstId = z
      .object({ [gitlab ? 'iid' : 'number']: z.int() })
      .safeParse(rows[0]);
    if (firstId.success) {
      const id = Object.values(firstId.data)[0];
      if (pageStarts.has(id)) {
        throw conflict('Git host repeated a page of pull requests');
      }
      pageStarts.add(id);
    }
    for (const row of rows) {
      const pull = pullOf(client.kind, row);
      if (matchesPull(pull, branch, base)) {
        return pull;
      }
    }
    if (
      !response.headers.get('link')?.includes('rel="next"') &&
      !response.headers.get('x-next-page') &&
      rows.length < 50
    ) {
      return null;
    }
  }
};

/**
 * Scrub the first commit line and neutralize mentions in the host's title.
 * @param {string} message - Commit message
 * @returns {string} Title truncated to 100 characters without a cut marker
 */
export const pullTitle = message =>
  truncate(scrubText(message.split('\n')[0], Infinity), 100).replaceAll(
    '@',
    '＠'
  );

/**
 * Render the publication details shared by all pull request hosts.
 * @param {string} template - Body format
 * @param {Job} job - Published job
 * @param {string} message - Verified tip's commit message
 * @param {string|null} publicUrl - Dashboard URL
 * @returns {string} Pull request body
 */
export const pullBody = (template, job, message, publicUrl) =>
  renderBody(
    template,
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

/**
 * Prepare the native GitLab or Gitea create payload.
 * @param {Client['kind']} kind - Provider
 * @param {{title:string,body:string,branch:string,base:string,options:Options}} input - Job pull request
 * @returns {{path:string,body:Record<string,unknown>}} Create request
 */
const createPayload = (kind, { title, body, branch, base, options }) => {
  if (kind === 'gitlab') {
    return {
      path: '/merge_requests',
      body: {
        title: options.draft ? `Draft: ${title}` : title,
        description: body,
        source_branch: branch,
        target_branch: base,
        labels: options.labels.join(','),
      },
    };
  }
  return {
    path: '/pulls',
    body: { title, body, head: branch, base },
  };
};

/**
 * Reject settings the native create endpoint would silently ignore.
 * @param {boolean} gitlab - Use merge requests
 * @param {Options} options - Project's delivery options
 */
const validateNativeOptions = (gitlab, options) => {
  if (!gitlab && options.draft) {
    throw conflict('Gitea draft pull requests must be opened on the host');
  }
  if (
    options.reviewers.length ||
    options.assignees.length ||
    options.requiredReviewers.length ||
    (!gitlab && options.labels.length)
  ) {
    throw conflict(
      'This host’s pull delivery does not support the configured reviewers, assignees or labels'
    );
  }
};

/**
 * Open a request for a verified branch when native PR delivery is configured.
 * @param {Client} client - Repository API
 * @param {{job:Job,project:Project,branch:string,commit:string,options:Options,publicUrl:string|null}} input - Job and verified branch
 * @returns {Promise<Pull>} Created or existing request
 */
export const deliverNativePull = async (
  client,
  { job, project, branch, commit, options, publicUrl }
) => {
  const gitlab = client.kind === 'gitlab';
  validateNativeOptions(gitlab, options);
  const base = options.base ?? project.defaultBranch;
  if (!base) {
    throw conflict('Configure the pull request base');
  }
  const branches = gitlab ? '/repository/branches' : '/branches';
  const head = await client.request(
    `${branches}/${encodeURIComponent(branch)}`,
    'code'
  );
  if (head.body?.commit?.id !== commit) {
    throw conflict('Delivery tip changed');
  }
  const previous = await previousPull(client, branch, base);
  if (previous) {
    return withMergedHead(client, previous);
  }
  const message = z.string().parse(head.body.commit.message);
  const title = pullTitle(message);
  const body = pullBody(options.template, job, message, publicUrl);
  const request = createPayload(client.kind, {
    title,
    body,
    branch,
    base,
    options,
  });
  const created = await client.request(request.path, 'pulls', request.body);
  const pull = pullOf(client.kind, created.body);
  if (!matchesPull(pull, branch, base)) {
    throw conflict('Git host returned a pull request for a different branch');
  }
  return pull;
};

/** Gitea's branch head can change after the merge. Read the PR's commits.
 * @param {Client} client - Repository API
 * @param {Pull} pull - Stored request
 * @returns {Promise<Pull>} Request with its head at merge if available */
async function withMergedHead(client, pull) {
  if (client.kind === 'gitlab' || pull.state !== 'merged') {
    return pull;
  }
  const commits = await client.request(
    `/pulls/${pull.number}/commits?limit=1`,
    'pulls'
  );
  return { ...pull, head: commits.body?.[0]?.sha };
}

/**
 * Read the current request even if its source branch was deleted after merge.
 * @param {Client} client - Repository API
 * @param {number} number - Host pull request or merge request number
 * @returns {Promise<Pull|null>} Current host state
 */
export const readNativePull = async (client, number) => {
  const root = client.kind === 'gitlab' ? '/merge_requests' : '/pulls';
  const result = await client.request(`${root}/${number}`, 'pulls');
  const pull = pullOf(client.kind, result.body);
  return pull && withMergedHead(client, pull);
};
