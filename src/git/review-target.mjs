import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { gitEnvironmentFrom } from '#executor/git.mjs';

import { targetTip } from './branches/archive.mjs';
import { transportFor } from './credentials.mjs';
import { matchesAccountHost, resolveProject } from './grant.mjs';
import { hostDeps } from './host-deps.mjs';
import { apiBase } from './hosts.mjs';
import { revokeInstallationToken } from './minting.mjs';
import { safeSource } from './remote.mjs';
import { prepareTransport } from './transport.mjs';

/** @import { Paths } from '#core/types.d.ts' */
/** @import { Project, ServiceDeps, Services } from '#services/types.d.ts' */
/** @typedef {Pick<ServiceDeps,'clock'> & Pick<Services,'git'|'settings'> & {paths:Paths,secretsService:Services['secrets']}} TargetDeps */

/** Read the remote advertisement outside any worker repository.
 * @param {string} home - Daemon home
 * @param {string} source - Saved remote
 * @param {string|null} baseRef - Work's target or the remote HEAD
 * @param {Record<string,string>} env - Scoped transport
 * @returns {Promise<string|null>} Verified tip, or null if absent */
async function readTip(home, source, baseRef, env) {
  const cwd = await mkdtemp(join(home, 'review-target-'));
  try {
    const tip = await targetTip(
      {
        cwd,
        env: {
          ...gitEnvironmentFrom(process.env),
          ...env,
          GIT_CEILING_DIRECTORIES: home,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
        },
        timeoutMs: 5000,
      },
      source,
      baseRef
    );
    return tip ?? null;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

/** Read a branch from the current project remote using scoped credentials.
 * @param {TargetDeps} deps - Leader's Git services
 * @param {Project} project - Saved repository
 * @param {string|null} baseRef - Work's target or the remote HEAD
 * @returns {Promise<string|null|undefined>} Tip, absent ref, or unavailable remote */
export async function advertisedReviewTip(deps, project, baseRef) {
  if (project.sourceKind !== 'git' || !safeSource(project.source)) {
    return;
  }
  try {
    const { account, accountFrom, repo } = await resolveProject(deps, project);
    const { home } = deps.paths;
    if (!account) {
      if (accountFrom !== 'mapping') {
        return await readTip(home, project.source, baseRef, {});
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
        return await readTip(home, project.source, baseRef, prepared.env);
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
