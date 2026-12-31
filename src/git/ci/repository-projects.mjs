import { resolveAccount } from '../grant.mjs';
import { installationBase, relativeRepository } from '../hosts.mjs';
import { parseRemote, repositoryHost } from '../remote.mjs';

/** @import { Project, Services } from '#services/types.d.ts' */
/** @import { githubRepository } from '../github-repository.mjs' */
/** @import { RepoRef } from '../types.d.ts' */
/** @typedef {Awaited<ReturnType<typeof githubRepository>>} Client */

/** Find plausible aliases while preserving the port for HTTPS.
 * @param {RepoRef} remote - Project remote
 * @param {URL} httpsBase - Installation with a normalized DNS hostname
 * @param {URL} sshBase - Installation with the port removed
 * @returns {string|null} Installation-relative path for a plausible alias */
function alternateRepository(remote, httpsBase, sshBase) {
  if (remote.transport === 'ssh') {
    const host = remote.host.replace(/\.?(?::\d+)?$/, '');
    return relativeRepository(sshBase.href, { ...remote, host }, 'ssh');
  }
  if (remote.transport === 'https') {
    const host = repositoryHost(remote.host.replace(/\.(?=:\d+$|$)/, ''));
    return relativeRepository(httpsBase.href, { ...remote, host });
  }
  return null;
}

/** Match repository paths against the bound GitHub installation. A plausible
 * alias without a matching account leaves the scope unknown.
 * @param {Pick<Services, 'git' | 'projects'>} services - Projects and account mappings
 * @param {Pick<Client, 'repo' | 'target'>} client - Bound repository
 * @returns {Promise<Project[]|null>} Projects sharing the repository, or unknown scope */
export async function repositoryProjects(services, { repo, target }) {
  const projects = await services.projects.list();
  const path = repo.path.toLowerCase();
  // A trailing DNS dot can spell the same endpoint. Only SSH can use a
  // different port for the same installation.
  const httpsBase = new URL(target.baseUrl);
  httpsBase.hostname = httpsBase.hostname.replace(/\.$/, '');
  const sshBase = new URL(httpsBase);
  sshBase.port = '';
  const shared = [];
  for (const project of projects) {
    const remote = project.sourceKind === 'git' && parseRemote(project.source);
    if (!remote) {
      continue;
    }
    const direct = relativeRepository(target.baseUrl, {
      ...remote,
      host: repositoryHost(remote.host),
    });
    if (direct?.toLowerCase() === path) {
      shared.push(project);
      continue;
    }
    const alternate = alternateRepository(remote, httpsBase, sshBase);
    if (alternate?.toLowerCase() !== path) {
      continue;
    }
    // Verify against the original endpoints before treating the scope as known.
    const mapping = await services.git.getMapping(project.id);
    const { account } = await resolveAccount(services, mapping, remote);
    if (
      account?.hostType !== 'github' ||
      (remote.transport === 'ssh' && account.method !== 'ssh') ||
      installationBase(account).replace(/\/+$/, '') !== target.baseUrl
    ) {
      return null;
    }
    shared.push(project);
  }
  return shared;
}
