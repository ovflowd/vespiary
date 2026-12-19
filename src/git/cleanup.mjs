import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { z } from 'zod';

import { conflict, invalid } from '#core/errors.mjs';
import { HARDENED_GIT } from '#executor/constants.mjs';
import { git } from '#executor/git.mjs';
import { isolatedEnv } from '#executor/publish.mjs';
import {
  currentBranchRules,
  protectedRefMatcher,
} from '#services/job-branch.mjs';

import { APP_TOOLS_PERMISSIONS } from './constants.mjs';
import { httpsToken, httpsUsername } from './credentials.mjs';
import { resolveProject } from './grant.mjs';
import { apiBase } from './hosts.mjs';
import { hostRequest, expectOk } from './http.mjs';
import { effectivePolicy } from './policy.mjs';
import { prepareTransport } from './transport.mjs';

/** @typedef {import('#src/types.d.ts').ModuleContext & {host:import('./types.d.ts').HostDeps}} Context */
export const cleanupBody = z.strictObject({
  project: z.string().min(1),
  confirm: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
const branchSchema = z.object({
  name: z.string(),
  protected: z.boolean(),
  commit: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }),
});
/** @typedef {z.infer<typeof branchSchema>} Branch */

/**
 * Require creation evidence independent of enqueue and result metadata.
 * @param {Branch} branch - Live branch
 * @param {string[]} rules - Protected names and patterns
 * @param {unknown} receipt - Local creation record
 * @param {string} source - Project repository
 * @returns {string|null} Reason to keep
 */
export const keepReason = (branch, rules, receipt, source) => {
  if (
    branch.protected ||
    protectedRefMatcher(rules)(`refs/heads/${branch.name}`)
  ) {
    return 'protected';
  }
  if (!/^vespiary\/j_[a-z0-9]{22}(?:-r[1-9]\d*)?$/.test(branch.name)) {
    return 'foreign name';
  }
  const saved = z
    .object({ source: z.string(), branch: z.string(), commit: z.string() })
    .safeParse(receipt);
  if (
    !saved.success ||
    saved.data.source !== source ||
    saved.data.branch !== branch.name
  ) {
    return 'creation unverified';
  }
  return saved.data.commit === branch.commit.sha ? null : 'tip changed';
};

/**
 * Delete only the advertised object, without inheriting repository hooks or rewrites.
 * @param {string} url - Canonical GitHub URL
 * @param {Branch} branch - Confirmed branch
 * @param {Record<string,string>} env - Scoped transport
 */
const removeRef = async (url, branch, env) => {
  const cwd = await mkdtemp(join(tmpdir(), 'vespiary-clean-'));
  try {
    const options = {
      cwd,
      env: isolatedEnv({ PATH: process.env.PATH ?? '/usr/bin', ...env }),
    };
    await git(['init', '--bare', '--template='], options);
    const ref = `refs/heads/${branch.name}`;
    await git(
      [
        ...HARDENED_GIT,
        '-c',
        'http.followRedirects=false',
        'push',
        '--porcelain',
        `--force-with-lease=${ref}:${branch.commit.sha}`,
        '--',
        url,
        `:${ref}`,
      ],
      options
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
};

/**
 * Open only the configured GitHub repository.
 * @param {Context} ctx - Primary
 * @param {import('#services/types.d.ts').Project} project - Saved source
 * @param {boolean} pulls - Request PR permissions for an app
 */
export const githubRepository = async (ctx, project, pulls = false) => {
  const { services } = ctx;
  const { repo, account } = await resolveProject(services, project);
  if (
    !repo ||
    repo.host !== 'github.com' ||
    !account ||
    apiBase(account) !== 'https://api.github.com' ||
    account.host !== 'github.com' ||
    account.hostType !== 'github' ||
    !/^[-\w]+\/[\w.-]+$/.test(repo.path) ||
    /\/\.{1,2}$/.test(repo.path)
  ) {
    throw invalid('Cleanup requires a github.com project and HTTPS account');
  }
  const { token, apiHost, expiresAt } = await httpsToken(ctx, account, {
    repo: repo.path,
    ...(pulls ? { permissions: APP_TOOLS_PERMISSIONS } : {}),
  });
  /** @param {string} suffix - Repository endpoint
   * @param {string} method - HTTP verb
   * @param {unknown} [body] - Request payload */
  const get = async (suffix, method = 'GET', body = undefined) => {
    const response = await hostRequest(
      apiHost.fetch,
      `https://api.github.com/repos/${repo.path}${suffix}`,
      { token, verifyEndpoint: true, method, body }
    );
    return expectOk(response, 'GitHub cleanup').body;
  };
  return { get, repo, account, token, expiresAt };
};
/** @typedef {(suffix:string)=>Promise<any>} Reader */

/**
 * Classify all pages before mutating any ref.
 * @param {Context['services']} services - Store
 * @param {string} source - Saved source
 * @param {Reader} get - Repository reader
 * @param {{rules:string[],base:string,skip:string|null,projectId:string}} options - Protected names, default and deferral
 */
export const preview = async (
  services,
  source,
  get,
  { rules, base, skip, projectId }
) => {
  const keep = [];
  const remove = [];
  for (let page = 1; ; page++) {
    const raw = await get(`/branches?per_page=100&page=${page}`);
    const branches = z.array(branchSchema).parse(raw);
    for (const branch of branches) {
      if (!branch.name.startsWith('vespiary/')) {
        continue;
      }
      const saved = await services.kv.get(
        'git-created',
        JSON.stringify([projectId, source, branch.name])
      );
      let reason = keepReason(branch, rules, saved, source);
      reason ??= skip;
      if (!reason) {
        const compare = await get(
          `/compare/${encodeURIComponent(base)}...${branch.commit.sha}?per_page=1`
        );
        if (
          !['behind', 'identical'].includes(compare?.status) ||
          compare?.ahead_by !== 0
        ) {
          reason = 'unmerged';
        }
      }
      if (reason) {
        keep.push({ name: branch.name, reason });
      } else {
        remove.push(branch);
      }
    }
    if (branches.length < 100) {
      break;
    }
  }
  return { remove, keep };
};

/**
 * Check protection and the tip again just before the leased push.
 * @param {Reader} get - Repository reader
 * @param {Branch} branch - Approved ref
 * @param {string} base - Remote default
 */
const recheck = async (get, branch, base) => {
  const current = await get(`/branches/${encodeURIComponent(branch.name)}`);
  const checked = branchSchema.parse(current);
  const latest = await get('');
  const diff = await get(
    `/compare/${encodeURIComponent(base)}...${branch.commit.sha}?per_page=1`
  );
  if (diff?.ahead_by !== 0 || !['behind', 'identical'].includes(diff?.status)) {
    throw conflict('Merge status changed');
  }
  if (
    checked.protected ||
    checked.name !== branch.name ||
    checked.commit.sha !== branch.commit.sha ||
    latest.default_branch !== base ||
    latest.delete_branch_on_merge
  ) {
    throw conflict('Branch policy changed. Preview again.');
  }
};
/**
 * Bind confirmation to the repository, base, names and tips.
 * @param {Context['services']} services - Primary services
 * @param {import('#services/types.d.ts').Project} project - Repository
 * @param {Awaited<ReturnType<typeof githubRepository>>} connection - Verified transport
 */
const planFor = async (services, project, { get, repo }) => {
  const defaults = await services.settings.get('gitPolicy');
  const policy = effectivePolicy(defaults, project.providerOverrides);
  const protectedNames = await currentBranchRules(project, services.settings);
  const info = await get('');
  const metadata = z
    .object({
      default_branch: z.string().min(1),
      delete_branch_on_merge: z.boolean().optional(),
      full_name: z.string(),
    })
    .parse(info);
  if (metadata.full_name.toLowerCase() !== repo.path.toLowerCase()) {
    throw conflict('Repository moved');
  }
  const rules = [...protectedNames, metadata.default_branch];
  let skip = policy.deleteMerged ? null : 'disabled';
  if (metadata.delete_branch_on_merge) {
    skip = 'host managed';
  }
  const { remove, keep } = await preview(services, project.source, get, {
    rules,
    base: metadata.default_branch,
    skip,
    projectId: project.id,
  });
  const confirm = createHash('sha256')
    .update(
      JSON.stringify([
        project.id,
        project.source,
        metadata.default_branch,
        remove,
      ])
    )
    .digest('hex');
  return { remove, keep, confirm, metadata };
};

/**
 * Rebuild the preview on confirmation. Host auto-deletion takes precedence.
 * @param {Context} ctx - Primary
 * @param {z.infer<typeof cleanupBody>} input - Project and optional preview digest
 * @param {string} actor - Audit identity
 * @param {typeof removeRef} removeBranch - Leased Git transport
 */
export const cleanup = async (ctx, input, actor, removeBranch = removeRef) => {
  const { services } = ctx;
  const project = await services.projects.get(input.project);
  const connection = await githubRepository(ctx, project);
  const { repo, account, token, expiresAt, get } = connection;
  const { remove, keep, confirm, metadata } = await planFor(
    services,
    project,
    connection
  );
  if (!input.confirm) {
    return { remove, keep, confirm };
  }
  if (input.confirm !== confirm) {
    throw conflict('Cleanup plan changed. Preview again.');
  }
  const transport = await prepareTransport(ctx.paths.home, {
    kind: 'https',
    host: repo.host,
    username: httpsUsername(account),
    password: token,
    expiresAt,
  });
  try {
    for (const branch of remove) {
      await recheck(get, branch, metadata.default_branch);
      await verifyPolicy(services, project, branch);
      await removeBranch(
        `https://github.com/${repo.path}.git`,
        branch,
        transport.env
      );
      await services.audit.record({
        actor,
        via: 'git',
        action: 'git.branch.deleted',
        target: project.id,
        data: { branch: branch.name, commit: branch.commit.sha },
      });
      const key = JSON.stringify([project.id, project.source, branch.name]);
      const record = await services.kv.get('git-created', key);
      if (record?.commit === branch.commit.sha) {
        await services.kv.compareAndSet('git-created', key, record, undefined);
      }
    }
  } finally {
    await transport.dispose();
  }
  return { deleted: remove, keep };
};

/**
 * Reject a settings change during a long scan.
 * @param {Context['services']} services - Primary services
 * @param {import('#services/types.d.ts').Project} project - Previewed repository
 * @param {Branch} branch - Ref to remove
 */
const verifyPolicy = async (services, project, branch) => {
  const latest = await services.projects.get(project.id);
  const defaults = await services.settings.get('gitPolicy');
  const policy = effectivePolicy(defaults, latest.providerOverrides);
  const rules = await currentBranchRules(latest, services.settings);
  const saved = await services.kv.get(
    'git-created',
    JSON.stringify([project.id, project.source, branch.name])
  );
  if (
    latest.source !== project.source ||
    !policy.deleteMerged ||
    keepReason(branch, rules, saved, project.source)
  ) {
    throw conflict('Git policy changed. Preview again.');
  }
};

/**
 * Only poll projects with locally witnessed branch creations.
 * @param {Context} ctx - Leader
 */
export const sweepBranches = async ctx => {
  if (!ctx.isLeader()) {
    return;
  }
  const keys = await ctx.services.kv.keys('git-created');
  if (!keys.length) {
    return;
  }
  const projects = await ctx.services.projects.list();
  const defaults = await ctx.services.settings.get('gitPolicy');
  for (const project of projects) {
    const prefix = JSON.stringify([project.id, project.source]).slice(0, -1);
    if (
      !keys.some(key => key.startsWith(prefix)) ||
      !effectivePolicy(defaults, project.providerOverrides).deleteMerged
    ) {
      continue;
    }
    try {
      const plan = await cleanup(ctx, { project: project.id }, 'system');
      if (plan.remove?.length && ctx.isLeader()) {
        await cleanup(
          ctx,
          { project: project.id, confirm: plan.confirm },
          'system'
        );
      }
    } catch {
      ctx.log.warn({ project: project.id }, 'Git branch cleanup unavailable');
    }
  }
};
