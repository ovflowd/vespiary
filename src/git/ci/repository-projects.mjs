import { resolveAccount } from '../grant.mjs';
import { installationBase, relativeRepository } from '../hosts.mjs';
import { parseRemote, repositoryHost } from '../remote.mjs';

/** @import { Project, Services } from '#services/types.d.ts' */
/** @import { githubRepository } from '../github-repository.mjs' */
/** @typedef {Awaited<ReturnType<typeof githubRepository>>} Client */

/** Match repository paths against the bound GitHub installation. A plausible
 * alternate SSH endpoint without a matching account leaves the scope unknown.
 * @param {Pick<Services, 'git' | 'projects'>} services - Projects and account mappings
 * @param {Pick<Client, 'repo' | 'target'>} client - Bound repository
 * @returns {Promise<Project[]|null>} Projects sharing the repository, or unknown scope */
export async function repositoryProjects(services, { repo, target }) {
  const projects = await services.projects.list();
  const path = repo.path.toLowerCase();
  // The HTTPS port says nothing about the SSH endpoint. Ignore it only
  // when looking for plausible aliases, not when checking their account.
  const sshBase = new URL(target.baseUrl);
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
    const alternate = relativeRepository(sshBase.href, remote, 'ssh');
    if (remote.transport !== 'ssh' || alternate?.toLowerCase() !== path) {
      continue;
    }
    const mapping = await services.git.getMapping(project.id);
    const { account } = await resolveAccount(services, mapping, remote);
    if (
      account?.hostType !== 'github' ||
      account.method !== 'ssh' ||
      installationBase(account).replace(/\/+$/, '') !== target.baseUrl
    ) {
      return null;
    }
    shared.push(project);
  }
  return shared;
}
