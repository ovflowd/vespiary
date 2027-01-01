/** @import { Branch as BranchType } from './types.d.ts' */

import { z } from 'zod';

import { conflict } from '#core/errors.mjs';
import { checkProtection } from '#executor/push.mjs';
import {
  currentBranchRules,
  protectedRefMatcher,
} from '#services/job-branch.mjs';

import { Limited } from '../ci/client.mjs';
import { replaced } from '../ci/replaced.mjs';
import { pages } from '../github-pages.mjs';
import { cleanupDestination, githubRepository } from '../github-repository.mjs';
import { resolveProject } from '../grant.mjs';
import { effectivePolicy } from '../policy.mjs';
import { forgetFinished } from '../queue/finished-work.mjs';
import { digest } from '../queue/policy.mjs';
import { prepareTransport } from '../transport.mjs';
import {
  archive,
  jobName,
  preserve,
  pushTips,
  recoverable,
} from './archive.mjs';
import { SIGHTINGS, classify, dependencies } from './plan.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { HostDeps } from '../types.d.ts' */

/** @typedef {ModuleContext & {host:HostDeps}} Context */
const pauseAfter = 3;

export const cleanupBody = z.strictObject({
  project: z.string().min(1),
  confirm: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export const cleanupRequest = cleanupBody.extend({
  restore: z.string().regex(jobName).optional(),
});
const branchSchema = z.object({
  name: z.string(),
  protected: z.boolean(),
  commit: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }),
});
const pullSchema = z.object({
  head: z.object({ ref: z.string() }),
  base: z.object({ ref: z.string() }),
});
/** @typedef {Awaited<ReturnType<typeof githubRepository>>['get']} Reader */

/**
 * @param {{name:string,reason:string}[]} rows - Decisions
 * @returns {{ reason: string; count: number | undefined; names: string[] | undefined; }[]}
 * Counts and branch names grouped by the reason for their classification.
 */
function grouped(rows) {
  return Object.entries(Object.groupBy(rows, row => row.reason)).map(
    ([reason, items]) => ({
      reason,
      count: items?.length,
      names: items?.map(row => row.name),
    })
  );
}

/** @import {Project} from '#services/types.d.ts' */
/** @typedef {z.infer<typeof branchSchema>} Branch */
/** @typedef {z.infer<typeof cleanupRequest>} Request */
/** @typedef {{actorPersonId?:string|null,tokenId?:string}} Behind */
/** @typedef {{ctx:Context,actor:string,behind?:Behind,checkCreation:(branch:string)=>Promise<void>,project:Project,get:Reader,path:string,url:string,restoreKey:string,options:Awaited<ReturnType<typeof archive>>}} Session */
/** @typedef {Awaited<ReturnType<typeof readPolicy>>} Config */

/** Read host and local policy again after preserving the confirmed tips.
 * @param {Session} session - Pinned remote
 * @returns {Promise<{ project: Project; policy: { deleteMerged: boolean; ownershipMaxAgeMinutes: number; retentionDays: number; delivery: 'branch' | 'pull-request' | 'merge-queue' | 'rules'; rules: { action: 'branch' | 'pull-request' | 'merge-queue'; kind?: 'review' | 'agent' | undefined; label?: string | undefined; minFiles?: number | undefined; minLines?: number | undefined; approved?: boolean | undefined; target?: string | undefined; requester?: 'agent' | 'owner' | undefined; path?: string | undefined; human?: boolean | undefined; }[]; fallback: 'branch' | 'pull-request' | 'merge-queue'; pullRequest: { draft: boolean; template: string; labels: string[]; reviewers: string[]; assignees: string[]; requiredReviewers: { path: string; reviewers: string[]; }[]; autoMerge: boolean; base?: string | undefined; }; landing: { checks: string[][]; baseBranches: string[]; approvalMode: 'per-entry' | 'standing'; approvalHours: number; requireSignature: boolean; requeueOnMovedBase: boolean; maxRetries: number; mergeMethod: 'squash' | 'rebase' | 'keep' | 'ff-only' | 'merge'; message: 'file' | 'job' | 'pr'; }; prePush: { command: string[]; timeoutSeconds: number; cwd: string; failure: 'block' | 'warn'; network?: boolean | undefined; }[]; preMerge: { command: string[]; timeoutSeconds: number; cwd: string; failure: 'block' | 'warn'; network?: boolean | undefined; }[]; postMerge: { command: string[]; timeoutSeconds: number; cwd: string; failure: 'block' | 'warn'; network?: boolean | undefined; }[]; repoPrePush: boolean; hookNetwork: 'none' | 'allowlist' | 'all'; hookHosts: string[]; }; rules: string[]; base: string; skip: string | null; now: number; }>}
 * The policy and repository state to revalidate before deleting refs.
 */
async function readPolicy({ ctx: { services, clock }, get, project, path }) {
  const info = await get('');
  const metadata = z
    .object({
      default_branch: z.string().min(1),
      delete_branch_on_merge: z.boolean().optional(),
      full_name: z.string(),
    })
    .parse(info);
  const latest = await services.projects.get(project.id);
  if (
    latest.source !== project.source ||
    metadata.full_name.toLowerCase() !== path.toLowerCase()
  ) {
    throw conflict('Repository moved');
  }
  const defaults = await services.settings.get('gitPolicy');
  const policy = effectivePolicy(defaults, latest.providerOverrides);
  const rules = await currentBranchRules(latest, services.settings);
  const base = metadata.default_branch;
  rules.push(base);

  let skip = policy.deleteMerged ? null : 'disabled';
  if (metadata.delete_branch_on_merge) {
    skip = 'host managed';
  }
  return { project: latest, policy, rules, base, skip, now: clock.now() };
}

/** @param {Session} session - Pinned remote
 * @param {Request} input - Restore request
 * @param {Config} config - Current policy
 * @returns {Promise<{ name: string; sha: string; expires: number; }>}
 * The backup record for the branch restored by the request.
 */
async function restore(
  {
    ctx: { services, clock },
    options,
    url,
    restoreKey,
    actor,
    behind,
    project,
    checkCreation,
  },
  input,
  config
) {
  const saved = await recoverable(options, clock.now());
  const row = saved.find(r => r.name === input.restore);
  if (
    input.confirm ||
    !row ||
    protectedRefMatcher(config.rules)(`refs/heads/${row.name}`)
  ) {
    throw conflict('Branch unavailable for restore');
  }
  await checkCreation(row.name);
  await pushTips(
    options,
    url,
    [{ name: row.name, commit: { sha: row.sha } }],
    true
  );
  await services.kv.transaction(async () => {
    // The row is made first, so that the first restore has one to lock too: the
    // list is written back whole.
    await services.kv.compareAndSet('git.restored', restoreKey, undefined, {});
    const restored = await services.kv.get('git.restored', restoreKey, {
      lock: true,
    });
    await services.kv.set('git.restored', restoreKey, {
      ...restored,
      [row.name]: clock.now(),
    });
  });
  await services.audit.record({
    actor,
    ...behind,
    via: 'git',
    action: 'git.branch.restored',
    target: project.id,
    data: { branch: row.name, commit: row.sha },
  });
  return row;
}

/** @param {Session} session - Pinned remote
 * @param {Branch[]} branches - Live refs
 * @param {Config} current - Policy
 * @returns {Promise<{ remove: (BranchType & { reason: string; })[]; keep: { name: string; reason: string; }[]; seen: { [k: string]: { sha: string; target: string; at: number; }; }; }>}
 * The current branch-removal plan and the evidence it used.
 */
async function plan(
  { ctx: { services }, get, project, options, url, restoreKey },
  branches,
  current
) {
  const open = await pages(get, '/pulls?state=open&', pullSchema);
  const pulls = new Set(open.flatMap(pr => [pr.head.ref, pr.base.ref]));
  const state = await dependencies(services, project, restoreKey);
  return classify({ options, url }, branches, state, {
    ...current,
    pulls,
    workBases: services.jobs.workBases,
  });
}

/** @param {Session} session - Pinned remote
 * @param {Config} config - Previewed policy
 * @param {(Branch & {reason:string})[]} remove - Approved batch */
async function apply(session, config, remove) {
  const { ctx, actor, behind, options, url, get, project } = session;
  const { clock, services } = ctx;
  await preserve(options, url, remove, clock.now());
  const live = [];
  for (const branch of remove) {
    const raw = await get(`/branches/${encodeURIComponent(branch.name)}`);
    live.push(branchSchema.parse(raw));
  }
  const latest = await readPolicy(session);
  const checked = await plan(session, live, latest);
  if (
    config.base !== latest.base ||
    JSON.stringify(checked.remove) !== JSON.stringify(remove) ||
    (actor === 'system' && !ctx.isLeader())
  ) {
    throw conflict('Cleanup plan changed. Preview again.');
  }
  await pushTips(options, url, remove);
  for (const branch of remove) {
    await replaced(services.kv, project, branch.name, branch.commit.sha);
    await services.audit.record({
      actor,
      ...behind,
      via: 'git',
      action: 'git.branch.deleted',
      target: project.id,
      data: {
        branch: branch.name,
        commit: branch.commit.sha,
        reason: branch.reason,
      },
    });
    const key = JSON.stringify([project.id, project.source, branch.name]);
    const record = await services.kv.get('git-created', key);
    if (record) {
      await services.kv.compareAndSet('git-created', key, record, undefined);
    }
  }
}

/** An approval ends once its branch moved or disappeared outside Vespiary.
 * @param {Session} session - Pinned remote
 * @param {Branch[]} inventory - Live refs
 * @param {number} at - When the host was asked for them */
async function observeAll({ ctx: { services }, project }, inventory, at) {
  const heads = new Map(inventory.map(b => [b.name, b.commit.sha]));
  const keys = await services.kv.keys('git-created');
  for (const key of keys) {
    const [id, source, name] = JSON.parse(key);
    if (id === project.id && source === project.source) {
      const head = heads.get(name) ?? null;
      await services.reviews.observe(id, name, head, { key, at });
    }
  }
}

/** @param {Session} session - Pinned remote
 * @param {Request} input - Preview or confirmation
 * @returns {Promise<{ restored: { name: string; sha: string; expires: number; }; remove?: undefined; keep?: undefined; confirm?: undefined; groups?: undefined; backups?: undefined; paused?: undefined; deleted?: undefined; } | { remove: (BranchType & { reason: string; })[]; keep: { name: string; reason: string; }[]; confirm: string; groups: { remove: { reason: string; count: number | undefined; names: string[] | undefined; }[]; keep: { reason: string; count: number | undefined; names: string[] | undefined; }[]; }; backups: { name: string; sha: string; expires: number; }[]; paused: boolean; restored?: undefined; deleted?: undefined; } | { deleted: (BranchType & { reason: string; })[]; keep: { name: string; reason: string; }[]; groups: { remove: { reason: string; count: number | undefined; names: string[] | undefined; }[]; keep: { reason: string; count: number | undefined; names: string[] | undefined; }[]; }; backups: { name: string; sha: string; expires: number; }[]; restored?: undefined; remove?: undefined; confirm?: undefined; paused?: undefined; }>}
 * A preview, deletion result, or restored backup according to the request.
 */
async function run(session, input) {
  const { project, actor, get, ctx, options, restoreKey } = session;
  const { services, clock } = ctx;
  const config = await readPolicy(session);
  if (input.restore) {
    const restored = await restore(session, input, config);
    return { restored };
  }
  const saved = await recoverable(options, clock.now());
  const askedAt = clock.now();
  const inventory = await pages(get, '/branches?', branchSchema);
  await observeAll(session, inventory, askedAt);
  const names = new Set(inventory.map(b => b.name));
  const backups = saved.filter(row => !names.has(row.name));
  const { remove, keep, seen } = await plan(
    session,
    inventory.filter(b => b.name.startsWith('vespiary/')),
    config
  );
  await services.kv.set(SIGHTINGS, restoreKey, seen);
  await forgetFinished(services, project, names);
  const groups = { remove: grouped(remove), keep: grouped(keep) };
  const confirm = digest(
    JSON.stringify([project.id, project.source, config.base, actor, remove])
  );
  if (!input.confirm) {
    const errors = await services.kv.get('git.cleanup.errors', project.id);
    const paused = (errors ?? 0) >= pauseAfter;
    return { remove, keep, confirm, groups, backups, paused };
  }
  if (input.confirm !== confirm) {
    throw conflict('Cleanup plan changed. Preview again.');
  }
  if (remove.length) {
    await apply(session, config, remove);
  }
  await services.kv.set('git.cleanup.errors', project.id, 0);
  remove.forEach(b => names.delete(b.name));
  const restoredTips = await recoverable(options, clock.now());
  return {
    deleted: remove,
    keep,
    groups,
    backups: restoredTips.filter(row => !names.has(row.name)),
  };
}
/** @param {Context} ctx - Primary
 * @param {Request & {behind?:Behind}} command - Preview, confirmation or restore, with the person and token behind it for the audit log
 * @param {string} actor - Audit identity
 * @param {string} [fixture] - Local test remote
 * @returns {Promise<{ restored: { name: string; sha: string; expires: number; }; remove?: undefined; keep?: undefined; confirm?: undefined; groups?: undefined; backups?: undefined; paused?: undefined; deleted?: undefined; } | { remove: (BranchType & { reason: string; })[]; keep: { name: string; reason: string; }[]; confirm: string; groups: { remove: { reason: string; count: number | undefined; names: string[] | undefined; }[]; keep: { reason: string; count: number | undefined; names: string[] | undefined; }[]; }; backups: { name: string; sha: string; expires: number; }[]; paused: boolean; restored?: undefined; deleted?: undefined; } | { deleted: (BranchType & { reason: string; })[]; keep: { name: string; reason: string; }[]; groups: { remove: { reason: string; count: number | undefined; names: string[] | undefined; }[]; keep: { reason: string; count: number | undefined; names: string[] | undefined; }[]; }; backups: { name: string; sha: string; expires: number; }[]; restored?: undefined; remove?: undefined; confirm?: undefined; paused?: undefined; }>}
 * The result for the repository authorized by the cleanup request.
 */
export async function cleanup(ctx, { behind, ...input }, actor, fixture) {
  const { services } = ctx;
  const project = await services.projects.get(input.project);
  const github = await githubRepository(ctx, project, 'cleanup');
  const { get, repo, target, fetch } = github;
  const { gitUrl, credential } = cleanupDestination(
    target.baseUrl,
    repo.path,
    github
  );
  const url = fixture ?? gitUrl;
  /**
   * @param {string} branch - Exact archived branch
   * @returns {Promise<void>}
   */
  const checkCreation = branch =>
    checkProtection(
      {
        url: gitUrl,
        branch,
        exists: false,
        restore: true,
        account: credential,
        protection: {
          type: 'github',
          api: target.apiUrl,
          baseUrl: target.baseUrl,
          method: github.account.method,
        },
      },
      fetch
    );
  const transport = await prepareTransport(ctx.paths.home, credential);
  try {
    const restoreKey = digest(JSON.stringify([project.id, project.source]));
    const options = await archive(ctx.paths.home, project, transport.env);

    const result = await run(
      {
        ctx,
        actor,
        behind,
        checkCreation,
        get,
        options,
        restoreKey,
        project,
        url,
        path: repo.path,
      },
      input
    );
    return result;
  } finally {
    await transport.dispose();
  }
}

/** @param {Context} ctx - Leader
 * @param {Project} project - Project to sweep
 * @param {number} errors - Consecutive failures */
async function sweepProject(ctx, project, errors) {
  const { settings, kv } = ctx.services;
  const defaults = await settings.get('gitPolicy');
  const policy = effectivePolicy(defaults, project.providerOverrides);
  if (!policy.deleteMerged || !policy.retentionDays) {
    return;
  }
  const { account, repo } = await resolveProject(ctx.services, project);
  if (!repo || account?.hostType !== 'github' || account.method === 'ssh') {
    return;
  }
  const input = { project: project.id };
  const preview = await cleanup(ctx, input, 'system');
  if (preview.remove?.length && ctx.isLeader()) {
    await cleanup(ctx, { ...input, confirm: preview.confirm }, 'system');
  } else if (errors) {
    await kv.set('git.cleanup.errors', project.id, 0);
  }
}
/** The live inventory is the restart cursor. Stop after three failed ticks until
 * an operator confirms a successful run.
 * @param {Context} ctx - Leader */
export async function sweepBranches(ctx) {
  if (!ctx.isLeader()) {
    return;
  }
  const { kv, projects, eventsLog } = ctx.services;

  const all = await projects.list();
  for (const project of all) {
    if (project.sourceKind !== 'git' || !project.pushBranches) {
      continue;
    }
    const saved = await kv.get('git.cleanup.errors', project.id);
    const errors = saved ?? 0;
    if (errors >= pauseAfter) {
      continue;
    }
    try {
      await sweepProject(ctx, project, errors);
    } catch (error) {
      if (error instanceof Limited) {
        continue;
      }
      ctx.log.warn({ project: project.id }, 'Git branch cleanup unavailable');
      await kv.set('git.cleanup.errors', project.id, errors + 1);
      if (errors + 1 === pauseAfter) {
        await eventsLog.append('alert', {
          subject: { kind: 'project', id: project.id },
          data: {
            level: 'warn',
            kind: 'git.cleanup',
            alertTitle: 'Branch cleanup paused',
            text: 'Three cleanup attempts failed. Check GitHub access and confirm a cleanup preview to resume.',
          },
        });
      }
    }
  }
}
