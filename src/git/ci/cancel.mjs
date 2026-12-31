import { z } from 'zod';

import { qualifiedBranchName } from '../branches/work-target.mjs';
import { githubRepository } from '../github-repository.mjs';
import { resolveProject } from '../grant.mjs';
import { relativeRepository } from '../hosts.mjs';
import { canAskAgain, HostHttpError } from '../http.mjs';
import { InstallationGrantDenied } from '../minting.mjs';
import { QUEUE_NAMESPACE } from '../queue/constants.mjs';
import { laneBases, policyFor } from '../queue/policy.mjs';
import { group } from '../queue/summary.mjs';
import { parseRemote, repositoryHost } from '../remote.mjs';
import {
  IncompleteResults,
  NoRequiredChecks,
  requiredChecks,
  resultsFor,
} from '../required-ci.mjs';
import { pending, replacement, repositoryKey } from './replaced.mjs';
import { optionalWorkflow, scanner } from './workflow.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Lane } from '../queue/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { HostDeps } from '../types.d.ts' */
/** @typedef {ModuleContext & {host:HostDeps}} Context */
/** @typedef {Awaited<ReturnType<typeof githubRepository>>} Client */
/** @typedef {z.infer<typeof replacement>} Move */

const denied = 'ci.cancel.denied';
const id = z.int().positive();
const name = z.string().trim().min(1);
const run = z.object({
  id,
  name,
  path: name,
  head_branch: z.string(),
  head_sha: z.string(),
  status: z.string(),
  event: z.string(),
  run_attempt: id,
  head_repository: z.object({ full_name: name }),
});
const runs = z.object({
  total_count: z.int().nonnegative(),
  workflow_runs: z.array(z.object({ id }).loose()),
});
const jobs = z.object({
  total_count: z.int().nonnegative(),
  jobs: z.array(
    z.object({
      id,
      name,
      run_id: id,
      head_sha: z.string(),
      status: z.string(),
      steps: z.array(z.object({ name })).nullish(),
    })
  ),
});
/** A workflow path may include an @ref suffix. Only the file goes to Contents.
 * @param {string} value - GitHub workflow path
 * @param {string} branch - Displaced branch
 * @returns {string|undefined} Validated repository-relative workflow path */
function workflowPath(value, branch) {
  const match = /^(\.github\/workflows\/[\w.-]+\.ya?ml)(?:@([^@]+))?$/.exec(
    value
  );
  if (match) {
    const [, path, ref] = match;
    if (ref === undefined || ref === branch || ref === `refs/heads/${branch}`) {
      return path;
    }
  }
}

/** The API filters are hints. Only first-attempt pushes from this repository
 * can belong to the update. A manual rerun keeps the original event.
 * @param {unknown} raw - GitHub run
 * @param {Move} move - Displaced commit
 * @param {string} repositoryPath - Repository
 * @returns {z.infer<typeof run>|undefined} A queued push candidate */
function eligible(raw, { branch, sha }, repositoryPath) {
  const { data: r } = run.safeParse(raw);
  if (
    r &&
    r.status === 'queued' &&
    r.event === 'push' &&
    r.run_attempt === 1 &&
    r.head_branch === branch &&
    r.head_sha === sha &&
    r.head_repository.full_name.toLowerCase() ===
      repositoryPath.toLowerCase() &&
    !scanner.test(r.name) &&
    !scanner.test(r.path)
  ) {
    const path = workflowPath(r.path, branch);
    if (path) {
      return { ...r, path };
    }
  }
}

/** Match repository paths inside the same GitHub installation, including
 * projects that use SSH or a different spelling of the repository name.
 * @param {Context} ctx - Leader
 * @param {Client} client - Bound repository
 * @returns {Promise<Project[]>} Projects sharing that repository */
async function repositoryProjects(ctx, { repo, target }) {
  const projects = await ctx.services.projects.list();
  return projects.filter(project => {
    const remote = project.sourceKind === 'git' && parseRemote(project.source);
    if (!remote) {
      return false;
    }
    const host =
      remote.transport === 'ssh'
        ? remote.host.replace(/:22$/, '')
        : remote.host;
    const path = relativeRepository(target.baseUrl, {
      ...remote,
      host: repositoryHost(host),
    });
    return path?.toLowerCase() === repo.path.toLowerCase();
  });
}

/** Collect the union across projects and targets. Only explicit absence means no rule.
 * @param {Context} ctx - Leader
 * @param {Project[]} projects - Projects sharing the repository
 * @param {Client['get']} get - Repository API
 * @returns {Promise<Set<string>>} Protected names */
async function protectedNames(ctx, projects, get) {
  const info = await get('');
  const base = z.object({ default_branch: name }).parse(info).default_branch;
  const branches = new Set([base]);
  const names = new Set(/** @type {string[]} */ ([]));
  for (const project of projects) {
    const policy = await policyFor(ctx, project);
    for (const check of policy.requiredChecks ?? []) {
      names.add(check);
    }
    for (const branch of laneBases(policy)) {
      branches.add(qualifiedBranchName(branch));
    }
  }
  for (const branch of branches) {
    try {
      const rule = await requiredChecks(
        path => get(`/${path}`),
        branch,
        false,
        true
      );
      for (const check of rule.checks) {
        names.add(check.context);
      }
    } catch (error) {
      if (!(error instanceof NoRequiredChecks)) {
        throw error;
      }
    }
  }
  return names;
}

/** Never cancel a whole workflow based on its title alone.
 * @param {Client['get']} get - Repository API
 * @param {z.infer<typeof run>} item - Queued push
 * @param {Set<string>} required - Required check names
 * @returns {Promise<boolean>} Whether every job can be dropped */
async function optional(get, item, required) {
  if (required.has(item.name)) {
    return false;
  }
  const rows = await resultsFor(
    get,
    { path: `/actions/runs/${item.id}/jobs`, schema: jobs },
    page => page.jobs,
    j => j.id
  ).catch(error => {
    if (error instanceof IncompleteResults) {
      return [];
    }
    throw error;
  });
  if (
    !rows.length ||
    !rows.every(
      job =>
        job.run_id === item.id &&
        job.head_sha === item.head_sha &&
        job.status === 'queued' &&
        !required.has(job.name) &&
        !scanner.test(job.name) &&
        !job.steps?.some(step => scanner.test(step.name))
    )
  ) {
    return false;
  }
  // A dependent job may not appear in the jobs list yet. Check the workflow
  // at this commit too, including scanner actions with generic job names.
  const raw = await get(`/contents/${item.path}?ref=${item.head_sha}`);
  return optionalWorkflow(raw, required);
}

/** A commit can still be waiting for checks in a different lane.
 * @param {Context} ctx - Leader
 * @param {Project[]} projects - Projects sharing the repository
 * @param {string} sha - Displaced commit
 * @returns {Promise<boolean>} Whether a queue still uses it */
async function inQueue({ services: { kv } }, projects, sha) {
  const ids = new Set(projects.map(project => project.id));
  const keys = await kv.keys(QUEUE_NAMESPACE);
  for (const key of keys) {
    /** @type {Lane|undefined} */
    const lane = await kv.get(QUEUE_NAMESPACE, key);
    if (
      lane &&
      ids.has(lane.project) &&
      lane.entries.some(
        e =>
          (e.inFlight || group(e) !== 'Retired') &&
          (e.head === sha || e.candidate === sha)
      )
    ) {
      return true;
    }
  }
  return false;
}

/** Recheck immediately before the request. A run can still finish in between.
 * @param {Context} ctx - Leader
 * @param {Client} client - Bound repository
 * @param {Move} move - Displaced commit
 * @param {z.infer<typeof run>} item - Workflow whose jobs were inspected */
async function cancelQueued(ctx, { get, repo, account }, move, item) {
  const project = await ctx.services.projects.get(move.project);
  if (repositoryKey(project.source) !== move.repository) {
    return;
  }
  const live = await resolveProject(ctx.services, project);
  if (
    live.account?.id !== account.id ||
    live.account.updatedAt !== account.updatedAt ||
    live.account.connectionRevision !== account.connectionRevision
  ) {
    return;
  }
  const url = `/actions/runs/${item.id}`;
  const detail = await get(url);
  const fresh = eligible(detail, move, repo.path);
  if (
    fresh?.id === item.id &&
    fresh.path === item.path &&
    fresh.name === item.name &&
    ctx.isLeader()
  ) {
    try {
      await get(`${url}/cancel`, 'POST');
    } catch (error) {
      if (!(error instanceof HostHttpError) || error.response.status !== 409) {
        throw error;
      }
    }
  }
}

/** @param {Context} ctx - Leader
 * @param {Client} client - Account scoped to the repository
 * @param {Move} move - Confirmed update or deletion */
async function cancel(ctx, client, move) {
  const { get, repo } = client;
  const { branch, sha } = move;
  const path = `/actions/runs?branch=${encodeURIComponent(branch)}&head_sha=${sha}&status=queued&event=push`;
  const listed = await resultsFor(
    get,
    { path, schema: runs },
    page => page.workflow_runs,
    r => r.id
  );
  /** @type {Project[]} */
  let projects = [];
  let required;
  for (const raw of listed) {
    const item = eligible(raw, move, repo.path);
    if (!item) {
      continue;
    }
    if (!required) {
      projects = await repositoryProjects(ctx, client);
      if (!projects.some(project => project.id === move.project)) {
        return;
      }
      required = await protectedNames(ctx, projects, get);
    }
    const safe = await optional(get, item, required);
    if (!safe) {
      continue;
    }
    // A restore or a landing can make this SHA current again.
    const heads = await get(`/commits/${sha}/branches-where-head`);
    if (!Array.isArray(heads) || heads.length) {
      return;
    }
    const needed = await inQueue(ctx, projects, sha);
    if (needed) {
      return;
    }
    await cancelQueued(ctx, client, move, item);
  }
}

/** @param {Client['account']} account - Selected account
 * @returns {boolean} Whether the account permits a cancellation attempt */
function canCancel(account) {
  const { connection } = account;
  // The scoped mint checks the target App installation's grant. Inspection
  // aggregates grants across every installation on the account.
  return (
    account.method !== 'ssh' &&
    (!connection ||
      (connection.selection.ci === 'write' &&
        (account.method === 'github-app' ||
          !connection.inspection.grants.some(
            g => g.capability === 'ci' && g.status === 'missing'
          ))))
  );
}

/** @param {unknown} error - GitHub request failure
 * @returns {boolean} Whether GitHub explicitly refused access */
function permissionRefused(error) {
  return (
    error instanceof HostHttpError &&
    !canAskAgain(error) &&
    (error instanceof InstallationGrantDenied ||
      (error.response.status === 403 && error.response.denied))
  );
}

/** Remember a refusal until the account changes. Unrelated GitHub errors and
 * shared rate limits must not disable later attempts.
 * @param {Context} ctx - Leader
 * @param {Move} move - Claimed publication */
async function processMove(ctx, move) {
  const { services, log } = ctx;
  const { kv } = services;
  const project = await services.projects.get(move.project);
  if (repositoryKey(project.source) !== move.repository) {
    return;
  }
  const { account } = await resolveProject(services, project);
  if (!account || account.hostType !== 'github') {
    return;
  }
  const key = JSON.stringify([account.id, move.repository]);
  const revision = JSON.stringify([
    account.updatedAt,
    account.connectionRevision,
  ]);
  const prior = await kv.get(denied, key);
  if (prior === revision) {
    return;
  }
  if (canCancel(account)) {
    try {
      const client = await githubRepository(ctx, project, 'cancel');
      if (
        client.account.id === account.id &&
        client.account.updatedAt === account.updatedAt &&
        client.account.connectionRevision === account.connectionRevision
      ) {
        await cancel(ctx, client, move);
      }
      return;
    } catch (error) {
      if (!permissionRefused(error)) {
        throw error;
      }
    }
  }
  const first = await kv.compareAndSet(denied, key, prior, revision);
  if (first) {
    log.warn(
      { account: account.id, project: project.id },
      'Queued runs left alone. Grant GitHub Actions write, Contents read and Administration read access for cancellation.'
    );
  }
}

/** Claim each move once, independently of CI observation and landing.
 * @param {Context} ctx - Daemon */
export async function cancelReplaced(ctx) {
  if (!ctx.isLeader()) {
    return;
  }
  const { kv } = ctx.services;
  const keys = await kv.keys(pending);
  for (const key of keys.slice(0, 20)) {
    if (!ctx.isLeader()) {
      return;
    }
    const raw = await kv.get(pending, key);
    if (!raw) {
      continue;
    }
    const claimed = await kv.compareAndSet(pending, key, raw, undefined);
    if (!claimed) {
      continue;
    }
    try {
      await processMove(ctx, replacement.parse(raw));
    } catch {
      ctx.log.warn('Could not check queued runs for a replaced commit');
    }
  }
}
