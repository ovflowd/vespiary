/** @import { FetchLike } from './types.d.ts' */

import { invalid } from '#core/errors.mjs';
import { targetOf } from '#src/githosts/adapters.mjs';
import { permissionDenied } from '#src/githosts/inspection.mjs';
import { requestPermission } from '#src/githosts/requests.mjs';

import { observe } from './branches/ownership.mjs';
import { checkLimit, checkResponse } from './ci/client.mjs';
import { GITHUB_API, GITHUB_WEB, APP_TOOLS_PERMISSIONS } from './constants.mjs';
import { httpsToken, httpsUsername } from './credentials.mjs';
import { refusal } from './github-rate-limit.mjs';
import { resolveProject } from './grant.mjs';
import { apiBase, installationRepository } from './hosts.mjs';
import { hostRequest, expectOk, HostHttpError } from './http.mjs';
import { effectivePolicy } from './policy.mjs';

/** @import { GitAccountRecord, HostDeps, RepoRef } from './types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Capability } from '#src/githosts/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */

/** @typedef {ModuleContext & {host:HostDeps}} Context */
/**
 * Associate a permission error with the affected feature.
 * @param {string} suffix - Repository endpoint
 * @returns {Capability} Capability
 */
const capabilityOf = suffix => {
  if (
    suffix.startsWith('/rules/branches/') ||
    /\/(?:check-runs|status|protection)(?:\b|\?)/.test(suffix)
  ) {
    return 'ci';
  }
  if (suffix.startsWith('/pulls')) {
    return 'pulls';
  }
  return suffix.startsWith('/issues') ? 'issues' : 'code';
};

/**
 * Limit GitHub API calls to the project's configured installation.
 * @param {GitAccountRecord} account - Project connection
 * @param {RepoRef} repo - Repository
 * @returns {{target:{apiUrl:string,baseUrl:string},path:string}} Repository API identity
 */
const repositoryTarget = (account, repo) => {
  const target =
    account.connection && account.hostType === 'github'
      ? targetOf({ kind: 'github', baseUrl: account.connection.baseUrl })
      : {
          apiUrl: GITHUB_API,
          host: 'github.com',
          baseUrl: GITHUB_WEB,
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
 * @param {boolean|'ci'|'cleanup'|'cancel'} pulls - Requested capability
 * @returns {Readonly<Record<string, string>> | undefined}
 * Effective permission names for the authenticated installation.
 */
const permissionsFor = pulls => {
  let permissions = /** @type {Readonly<Record<string,string>>|undefined} */ (
    pulls ? APP_TOOLS_PERMISSIONS : undefined
  );
  if (pulls === 'cleanup') {
    permissions = {
      contents: 'write',
      metadata: 'read',
      pull_requests: 'read',
    };
  }
  if (pulls === 'cancel') {
    return { contents: 'read', administration: 'read', actions: 'write' };
  }
  if (pulls === 'ci') {
    permissions = {
      contents: 'read',
      metadata: 'read',
      checks: 'read',
      statuses: 'read',
      administration: 'read',
    };
  }

  return permissions;
};

/** @param {Context} ctx - Primary
 * @param {string} id - Git account
 * @param {Awaited<ReturnType<typeof hostRequest>>} response - GitHub API */
const observeLimit = async (ctx, id, response) => {
  await checkResponse(
    ctx,
    id,
    {
      status: response.status,
      headers: response.headers,
      ...refusal(response.body),
    },
    null
  );
  await checkLimit(ctx, id);
};

/** A generic 404 can hide denied access. Only explicit replies prove absence.
 * @param {Awaited<ReturnType<typeof hostRequest>>} response - GitHub reply
 * @param {string} suffix - Repository endpoint
 * @param {string} method - HTTP verb
 * @param {boolean} ci - Reading required checks
 * @returns {any} The accepted body, or undefined for absent classic checks
 */
function repositoryBody(response, suffix, method, ci) {
  if (
    ci &&
    method === 'GET' &&
    /^\/branches\/[^/]+\/protection\/required_status_checks$/.test(suffix) &&
    response.status === 404 &&
    (response.body?.message === 'Branch not protected' ||
      response.body?.message === 'Required status checks not enabled')
  ) {
    return undefined;
  }
  return expectOk(response, 'GitHub request').body;
}

/** @param {Context['services']} services - Primary
 * @param {Project} project - Configured repository
 * @param {string} suffix - Repository endpoint
 * @param {{response:Awaited<ReturnType<typeof hostRequest>>,askedAt:number}} answer
 * - GitHub reply and when it was asked for */
async function observeBranch(services, project, suffix, { response, askedAt }) {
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
      askedAt,
    });
  }
}

/** Ask the owner for the access that GitHub just refused.
 * @param {Context} ctx - Primary
 * @param {GitAccountRecord} account - Whose request it was
 * @param {{suffix:string,method:string}} request - What was refused
 * @returns {ReturnType<typeof requestPermission>} The stored request */
function askFor({ services, clock }, account, { suffix, method }) {
  return requestPermission(services.git, account.id, {
    group: capabilityOf(suffix),
    access: method === 'GET' ? 'read' : 'write',
    now: clock.now(),
    revision: account.connectionRevision ?? 0,
  });
}

/**
 * Open only the configured GitHub repository.
 * @param {Context} ctx - Primary
 * @param {Project} project - Saved source
 * @param {boolean|'ci'|'cleanup'|'cancel'} pulls - Request PR or required CI permissions for an app
 * @returns {Promise<{ target: { apiUrl: string; baseUrl: string; }; fetch: FetchLike; account: GitAccountRecord; token: string; expiresAt: number | null; get: (suffix: string, method?: string, body?: unknown) => Promise<any>; repo: { path: string; host: string; transport: 'https' | 'ssh' | 'other'; }; }>}
 * A host client and credential scoped to the configured repository.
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

  const ci = pulls === 'ci' || pulls === 'cancel';
  const limited = pulls === 'cleanup' || pulls === 'cancel';
  if (limited) {
    await checkLimit(ctx, account.id);
  }
  const { token, apiHost, expiresAt, checkCurrent } = await httpsToken(
    ctx,
    account,
    {
      repo: path,
      permissions: permissionsFor(pulls),
    }
  ).catch(async error => {
    if (limited && error instanceof HostHttpError) {
      // Record throttling while preserving explicit permission errors for the caller.
      await checkResponse(ctx, account.id, error.response, null);
      await checkLimit(ctx, account.id);
    }
    throw error;
  });
  const fetch = apiHost.fetch;
  /** @param {string} suffix - Repository endpoint
   * @param {string} method - HTTP verb
   * @param {unknown} [body] - Request payload
   * @returns {Promise<any>} The accepted API response body.
   */
  const get = async (suffix, method = 'GET', body = undefined) => {
    if (limited) {
      await checkLimit(ctx, account.id);
    }
    await checkCurrent?.();
    const askedAt = ctx.clock.now();
    const response = await hostRequest(
      fetch,
      `${target.apiUrl}/repos/${path}${suffix}`,
      { token, verifyEndpoint: true, method, body }
    );
    if (limited) {
      await observeLimit(ctx, account.id, response);
    }
    if (
      pulls !== 'cancel' &&
      account.connection &&
      permissionDenied(response)
    ) {
      await askFor(ctx, account, { suffix, method });
    }
    const answer = { response, askedAt };
    await observeBranch(services, project, suffix, answer);
    return repositoryBody(response, suffix, method, ci);
  };
  const auth = { account, token, expiresAt };

  return { get, repo: { ...repo, path }, ...auth, target, fetch };
};

/** @param {string} base - Validated installation
 * @param {string} path - Installation-relative repository
 * @param {Pick<Awaited<ReturnType<typeof githubRepository>>, 'account'|'token'|'expiresAt'>} auth - Cleanup access
 * @returns {{ gitUrl: string; credential: { kind: 'https'; host: string; installationPath: string; username: string; password: string; expiresAt: number | null; }; }}
 * The repository URL and installation credential used by cleanup.
 */
export function cleanupDestination(base, path, { account, token, expiresAt }) {
  const installation = new URL(base);

  return {
    gitUrl: `${base}/${path}.git`,
    credential: {
      kind: /** @type {const} */ ('https'),
      host: installation.host,
      installationPath: installation.pathname.replace(/\/+$/, ''),
      username: httpsUsername(account),
      password: token,
      expiresAt,
    },
  };
}
