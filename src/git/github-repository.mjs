import { invalid } from '#core/errors.mjs';

import { APP_TOOLS_PERMISSIONS } from './constants.mjs';
import { httpsToken } from './credentials.mjs';
import { resolveProject } from './grant.mjs';
import { apiBase } from './hosts.mjs';
import { hostRequest, expectOk } from './http.mjs';
import { observe } from './ownership.mjs';
import { effectivePolicy } from './policy.mjs';

/** @typedef {import('#src/types.d.ts').ModuleContext & {host:import('./types.d.ts').HostDeps}} Context */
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
    if (
      suffix.startsWith('/branches/') &&
      [200, 404].includes(response.status)
    ) {
      const defaults = await services.settings.get('gitPolicy');
      const policy = effectivePolicy(defaults, project.providerOverrides);
      const name = decodeURIComponent(suffix.slice('/branches/'.length));
      await observe(services, project, name, {
        sha:
          response.status === 404 ? null : (response.body?.commit?.sha ?? null),
        maxMinutes: policy.ownershipMaxAgeMinutes,
      });
    }
    return expectOk(response, 'GitHub cleanup').body;
  };
  return { get, repo, account, token, expiresAt };
};
