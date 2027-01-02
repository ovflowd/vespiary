import { z } from 'zod';

import { qualifiedBranchName } from '../branches/work-target.mjs';
import { githubRepository } from '../github-repository.mjs';
import { resolveProject } from '../grant.mjs';
import { canAskAgain, HostHttpError } from '../http.mjs';
import { InstallationGrantDenied } from '../minting.mjs';
import { QUEUE_NAMESPACE } from '../queue/constants.mjs';
import { laneBases, policyFor } from '../queue/policy.mjs';
import { group } from '../queue/summary.mjs';
import {
  IncompleteResults,
  NoRequiredChecks,
  requiredChecks,
  resultsFor,
} from '../required-ci.mjs';
import { Limited } from './client.mjs';
import {
  nextReceipt,
  pending,
  replacement,
  repositoryKey,
} from './replaced.mjs';
import { repositoryProjects } from './repository-projects.mjs';
import { optionalWorkflow, scanner, workflowPath } from './workflow.mjs';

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
export const runs = z.object({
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
/** The API filters are hints. Only first-attempt pushes from this repository
 * can belong to the update. A manual rerun keeps the original event.
 * @param {unknown} raw - GitHub run
 * @param {Move} move - Displaced commit
 * @param {string} repositoryPath - Repository
 * @returns {z.infer<typeof run>|undefined} An active push candidate */
export function eligible(raw, { branch, sha }, repositoryPath) {
  const { data: r } = run.safeParse(raw);
  if (
    r &&
    ['queued', 'in_progress'].includes(r.status) &&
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
 * @param {z.infer<typeof run>} item - Active push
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
        (job.status === 'queued' ||
          (item.status === 'in_progress' &&
            ['in_progress', 'completed'].includes(job.status))) &&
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
          (e.head === sha ||
            e.candidate === sha ||
            e.base === sha ||
            e.checkedHead === sha ||
            e.checkedBase === sha)
      )
    ) {
      return true;
    }
  }
  return false;
}

/** @param {Context} ctx - Leader
 * @param {Client} client - Bound account
 * @param {Move} move - Displaced commit
 * @returns {Promise<boolean>} Whether this account still serves the project */
async function stillBound(ctx, { account }, move) {
  const project = await ctx.services.projects.get(move.project);
  if (repositoryKey(project.source) !== move.repository) {
    return false;
  }
  const live = await resolveProject(ctx.services, project);
  return (
    live.account?.id === account.id &&
    live.account.updatedAt === account.updatedAt &&
    live.account.connectionRevision === account.connectionRevision
  );
}

/** Recheck immediately before the request. A run can still finish in between.
 * @param {Context} ctx - Leader
 * @param {Client} client - Bound repository
 * @param {Move} move - Displaced commit
 * @param {{item:z.infer<typeof run>,projects:Project[]}} inspected - Workflow and projects */
async function cancelActive(ctx, client, move, { item, projects }) {
  const { sha } = move;
  const { get, repo } = client;
  const url = `/actions/runs/${item.id}`;
  const detail = await get(url);
  const fresh = eligible(detail, move, repo.path);
  if (
    fresh?.id === item.id &&
    fresh.status === item.status &&
    fresh.path === item.path &&
    fresh.name === item.name &&
    ctx.isLeader()
  ) {
    // A restore or a landing can make this SHA current again.
    const heads = await get(`/commits/${sha}/branches-where-head`);
    if (!Array.isArray(heads) || heads.length) {
      return;
    }
    const needed = await inQueue(ctx, projects, sha);
    const bound = await stillBound(ctx, client, move);
    if (needed || !bound || !ctx.isLeader()) {
      return;
    }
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
 * @param {Client} client - Bound repository
 * @param {string} project - Publication project
 * @returns {Promise<{projects:Project[],required:Set<string>}|undefined>} All shared protections */
export async function cancellationScope(ctx, client, project) {
  const projects = await repositoryProjects(ctx.services, client);
  if (projects?.some(p => p.id === project)) {
    const required = await protectedNames(ctx, projects, client.get);
    return { projects, required };
  }
}

/** @param {Context} ctx - Leader
 * @param {Client} client - Account scoped to the repository
 * @param {Move} move - Published commit that may have been displaced */
async function cancel(ctx, client, move) {
  const { get, repo } = client;
  const { branch, sha } = move;
  const path = `/actions/runs?branch=${encodeURIComponent(branch)}&head_sha=${sha}&event=push`;
  const listed = await resultsFor(
    get,
    { path, schema: runs },
    page => page.workflow_runs,
    r => r.id
  );
  let scope;
  for (const raw of listed) {
    const item = eligible(raw, move, repo.path);
    if (!item) {
      continue;
    }
    if (!scope) {
      // Most runs in a backlog can still be current. Avoid inspecting every
      // workflow on those tips, then check again just before cancellation.
      const heads = await get(`/commits/${sha}/branches-where-head`);
      if (!Array.isArray(heads) || heads.length) {
        return;
      }
      scope = await cancellationScope(ctx, client, move.project);
      if (!scope) {
        return;
      }
    }
    const safe = await optional(get, item, scope.required);
    if (!safe) {
      continue;
    }
    await cancelActive(ctx, client, move, { item, projects: scope.projects });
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
 * @param {Pick<Move,'project'|'repository'>} move - Repository binding
 * @param {(client:Client,project:Project)=>Promise<void>} work - Scoped requests */
export async function withRepository(ctx, move, work) {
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
        await work(client, project);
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
      'Active runs left alone. Grant GitHub Actions write, Contents read and Administration read access for cancellation.'
    );
  }
}

/** Claim one publication per tick. While GitHub is throttling an account,
 * leave its receipts available to a later leader.
 * @param {Context} ctx - Daemon
 * @param {boolean} preferRetry - Whether to look for a due retry first
 * @returns {Promise<boolean>} Whether a receipt was available */
export async function cancelReplaced(ctx, preferRetry = false) {
  if (!ctx.isLeader()) {
    return false;
  }
  const receipt = await nextReceipt(
    ctx.services.kv,
    ctx.host.now(),
    preferRetry
  );
  if (!receipt || !ctx.isLeader()) {
    return false;
  }
  const { kv } = ctx.services;
  const { key, raw } = receipt;
  const claimed = await kv.compareAndSet(pending, key, raw, undefined);
  if (claimed) {
    try {
      const move = replacement.parse(raw);
      await withRepository(ctx, move, client => cancel(ctx, client, move));
    } catch (error) {
      if (error instanceof Limited) {
        await kv.compareAndSet(pending, key, undefined, {
          ...raw,
          retryAt: error.until,
        });
      }
      ctx.log.warn('Could not check active runs for a replaced commit');
    }
  }
  return true;
}
