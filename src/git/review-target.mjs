import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { gitEnvironmentFrom } from '#executor/git.mjs';

import { advertisedBranch, targetTip } from './branches/archive.mjs';
import { transportFor } from './credentials.mjs';
import { matchesAccountHost, resolveProject } from './grant.mjs';
import { hostDeps } from './host-deps.mjs';
import { apiBase } from './hosts.mjs';
import { revokeInstallationToken } from './minting.mjs';
import { safeSource } from './remote.mjs';
import { prepareTransport } from './transport.mjs';

/** @import { GitOptions } from '#executor/types.d.ts' */
/** @import { Paths } from '#core/types.d.ts' */
/** @import { Project, ServiceDeps, Services } from '#services/types.d.ts' */
/** @typedef {Pick<ServiceDeps,'clock'> & Pick<Services,'git'|'settings'> & {paths:Paths,secretsService:Services['secrets']}} TargetDeps */

/** Read the remote advertisement outside any worker repository.
 * @param {string} home - Daemon home
 * @param {Record<string,string>} env - Scoped transport
 * @param {(options:GitOptions)=>Promise<string|null>} read - Remote probe
 * @returns {Promise<string|null>} Verified answer, or null if absent */
async function inIsolation(home, env, read) {
  const cwd = await mkdtemp(join(home, 'review-target-'));
  try {
    return await read({
      cwd,
      env: {
        ...gitEnvironmentFrom(process.env),
        ...env,
        GIT_CEILING_DIRECTORIES: home,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
      timeoutMs: 5000,
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

/** Probe the current project remote using scoped credentials.
 * @param {TargetDeps} deps - Leader's Git services
 * @param {Project} project - Saved repository
 * @param {(options:GitOptions)=>Promise<string|null>} read - Remote probe
 * @returns {Promise<string|null|undefined>} Verified answer, absence, or unavailable remote */
async function probe(deps, project, read) {
  if (project.sourceKind !== 'git' || !safeSource(project.source)) {
    return;
  }
  try {
    const { account, accountFrom, repo } = await resolveProject(deps, project);
    const { home } = deps.paths;
    if (!account) {
      if (accountFrom !== 'mapping') {
        return await inIsolation(home, {}, read);
      }
      return;
    }
    if (!repo || !matchesAccountHost(account.host, repo, account.method)) {
      return;
    }
    const services = { git: deps.git, secrets: deps.secretsService };
    const host = hostDeps({ ...deps, services: { settings: deps.settings } });
    const connection = await transportFor({ services, host }, account, repo);
    try {
      const prepared = await prepareTransport(home, connection.transport);
      try {
        await connection.checkCurrent?.();
        return await inIsolation(home, prepared.env, read);
      } finally {
        await prepared.dispose();
      }
    } finally {
      if (connection.minted && connection.transport.kind === 'https') {
        await revokeInstallationToken(
          host,
          /** @type {string} */ (apiBase(account)),
          connection.transport.password
        );
      }
    }
  } catch {
    return undefined;
  }
}

/** @param {TargetDeps} deps - Leader's Git services
 * @param {Project} project - Saved repository
 * @param {string|null} baseRef - Exact branch or remote HEAD
 * @returns {Promise<string|null|undefined>} Tip, absent ref, or unavailable remote */
export function advertisedReviewTip(deps, project, baseRef) {
  return probe(deps, project, async options => {
    const tip = await targetTip(options, project.source, baseRef);
    return tip ?? null;
  });
}

/** @param {TargetDeps} deps - Leader's Git services
 * @param {Project} project - Saved repository
 * @param {string} literal - Project default starting with origin/
 * @returns {Promise<string|null|undefined>} Hosted branch, absence, or unavailable remote */
export function advertisedQueueBranch(deps, project, literal) {
  return probe(deps, project, options =>
    advertisedBranch(options, project.source, literal)
  );
}

/** Only a live answer can confirm that a conflict recorded at publication
 * still applies. A local checkout may belong to another node.
 * @param {TargetDeps} deps - Leader's Git services
 * @param {Project} project - Saved repository
 * @param {string|null} baseRef - Work's target or the remote HEAD
 * @returns {Promise<string|undefined>} Verified tip, if available */
export async function liveReviewTarget(deps, project, baseRef) {
  const tip = await advertisedReviewTip(deps, project, baseRef);
  return tip ?? undefined;
}
