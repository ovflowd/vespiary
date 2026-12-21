import { invalid } from '#core/errors.mjs';
import { targetOf } from '#src/githosts/adapters.mjs';
import { permissionDenied } from '#src/githosts/inspection.mjs';
import { requestPermission } from '#src/githosts/requests.mjs';

import { APP_TOOLS_PERMISSIONS } from './constants.mjs';
import { httpsToken } from './credentials.mjs';
import { resolveProject } from './grant.mjs';
import { apiBase, installationRepository } from './hosts.mjs';
import { hostRequest, expectOk } from './http.mjs';
import { observe } from './ownership.mjs';
import { effectivePolicy } from './policy.mjs';

/** @typedef {import('#src/types.d.ts').ModuleContext & {host:import('./types.d.ts').HostDeps}} Context */
/**
 * Associate a permission error with the affected feature.
 * @param {string} suffix - Repository endpoint
 * @returns {import('#src/githosts/types.d.ts').Capability} Capability
 */
const capabilityOf = suffix => {
  if (/\/(?:check-runs|status|protection)(?:\b|\?)/.test(suffix)) {
    return 'ci';
  }
  if (suffix.startsWith('/pulls')) {
    return 'pulls';
  }
  return suffix.startsWith('/issues') ? 'issues' : 'code';
};

/**
 * Limit GitHub API calls to the project's configured installation.
 * @param {import('./types.d.ts').GitAccountRecord} account - Project connection
 * @param {import('./types.d.ts').RepoRef} repo - Repository
 * @returns {{target:{apiUrl:string},path:string}} Repository API identity
 */
const repositoryTarget = (account, repo) => {
  const target =
    account.connection && account.hostType === 'github'
      ? targetOf({ kind: 'github', baseUrl: account.connection.baseUrl })
      : {
          apiUrl: 'https://api.github.com',
          host: 'github.com',
          baseUrl: 'https://github.com',
        };
  const path = installationRepository(target.baseUrl, repo);
  if (
    repo.host !== target.host ||
    account.host !== target.host ||
    account.hostType !== 'github' ||
    apiBase(account) !== target.apiUrl ||
    !/^[-\w]+\/[\w.-]+$/.test(path) ||
    /\/\.{1,2}$/.test(path)
  ) {
    throw invalid(
      'This operation requires a GitHub repository and a matching HTTPS connection'
    );
  }
  return { target, path };
};

/**
 * Open only the configured GitHub repository.
 * @param {Context} ctx - Primary
 * @param {import('#services/types.d.ts').Project} project - Saved source
 * @param {boolean|'ci'} pulls - Request PR or required CI permissions for an app
 */
export const githubRepository = async (ctx, project, pulls = false) => {
  const { services } = ctx;
  const { repo, account } = await resolveProject(services, project);
  if (!account || !repo) {
    throw invalid(
      'This operation requires a GitHub repository and a matching HTTPS connection'
    );
  }
  const { target, path } = repositoryTarget(account, repo);
  let permissions = /** @type {Readonly<Record<string,string>>|undefined} */ (
    pulls ? APP_TOOLS_PERMISSIONS : undefined
  );
  if (pulls === 'ci') {
    permissions = {
      contents: 'read',
      metadata: 'read',
      checks: 'read',
      statuses: 'read',
      administration: 'read',
    };
  }
  const { token, apiHost, expiresAt } = await httpsToken(ctx, account, {
    repo: path,
    permissions,
  });
  const fetch = apiHost.fetch;
  /** @param {string} suffix - Repository endpoint
   * @param {string} method - HTTP verb
   * @param {unknown} [body] - Request payload */
  const get = async (suffix, method = 'GET', body = undefined) => {
    const response = await hostRequest(
      fetch,
      `${target.apiUrl}/repos/${path}${suffix}`,
      { token, verifyEndpoint: true, method, body }
    );
    if (account.connection && permissionDenied(response)) {
      await requestPermission(services.git, account.id, {
        group: capabilityOf(suffix),
        access: method === 'GET' ? 'read' : 'write',
        now: ctx.clock.now(),
        revision: account.connectionRevision ?? 0,
      });
    }
    if (
      /^\/branches\/[^/]+$/.test(suffix) &&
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
  return { get, repo: { ...repo, path }, account, token, expiresAt };
};
