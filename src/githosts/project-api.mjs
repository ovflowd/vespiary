import { httpsToken } from '#git/credentials.mjs';
import { resolveProject } from '#git/grant.mjs';
import { installationRepository } from '#git/hosts.mjs';
import { expectOk } from '#git/http.mjs';

import { adapters, callHost, repoPath } from './adapters.mjs';
import { connectionTarget } from './connection.mjs';
import { permissionDenied } from './inspection.mjs';
import { requestPermission } from './requests.mjs';

/** @import { HostResponse } from '#git/http.mjs' */
/** @import { GitRouteContext } from '#git/routes.mjs' */
/** @import { GitAccountRecord, RepoRef } from '#git/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { Capability, HostTarget } from './types.d.ts' */

/**
 * Resolve a credential on the daemon and translate denials into account notices.
 * @param {Pick<GitRouteContext,'host'|'services'|'clock'>} ctx - Host services
 * @param {GitAccountRecord} account - Project connection
 * @param {RepoRef} repo - Repository from the project's remote
 * @returns {Promise<{kind:HostTarget['kind'], request:(path:string,group:Capability,body?:unknown)=>Promise<HostResponse>}>} Bound API client
 */
export const projectClient = async (ctx, account, repo) => {
  const target = connectionTarget(account);
  const path = installationRepository(target.baseUrl, repo);
  const prefix = `${adapters[target.kind].root}/${repoPath(path, target.kind === 'gitlab')}`;
  const credential = await httpsToken(ctx, account, { repo: path });
  const fetch = credential.apiHost.fetch;
  return {
    kind: target.kind,
    /**
     * Call a repository resource using the provider's API.
     * @param {string} endpoint - Adapter resource
     * @param {Capability} group - Access needed
     * @param {unknown} [body] - Create request
     * @returns {Promise<HostResponse>} Checked reply
     */
    async request(endpoint, group, body) {
      const response = await callHost(fetch, target, prefix + endpoint, {
        token: credential.token,
        auth:
          account.method === 'oauth' ? `Bearer ${credential.token}` : undefined,
        ...(body === undefined ? {} : { method: 'POST', body }),
      });
      if (permissionDenied(response)) {
        await requestPermission(ctx.services.git, account.id, {
          group,
          access: body === undefined ? 'read' : 'write',
          now: ctx.clock.now(),
          revision: account.connectionRevision ?? 0,
        });
      }
      return expectOk(response, 'Git host operation');
    },
  };
};

/**
 * Use the native push-delivery API of a GitLab or Gitea connection.
 * @param {Pick<GitRouteContext,'host'|'services'|'clock'>} ctx - Host services
 * @param {Project} project - Project configuration
 * @returns {Promise<Awaited<ReturnType<typeof projectClient>>|null>} Project API
 */
export const alternateProjectClient = async (ctx, project) => {
  const { account, repo } = await resolveProject(ctx.services, project);
  if (
    !account?.connection ||
    !repo ||
    !['gitlab', 'gitea'].includes(account.hostType)
  ) {
    return null;
  }
  return projectClient(ctx, account, repo);
};
