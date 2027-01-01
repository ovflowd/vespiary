import { httpsToken } from '#git/credentials.mjs';
import { hasRateLimitMessage } from '#git/github-rate-limit.mjs';
import { resolveProject } from '#git/grant.mjs';
import { hostDeps } from '#git/host-deps.mjs';
import {
  apiIdentity,
  authHeader,
  requireApi,
  installationBase,
  relativeRepository,
} from '#git/hosts.mjs';
import { expectOk, hostRequest } from '#git/http.mjs';
import { revokeInstallationToken } from '#git/minting.mjs';

import { bindProvider } from './forge-items.mjs';
import { listOpen } from './forge-list.mjs';
import { hostKind, validRepo } from './references.mjs';

/** @import { HostResponse } from '#git/http.mjs' */
/** @import { FetchLike, GitAccountRecord } from '#git/types.d.ts' */
/** @import {IssueProviderFactory, ForgeRequest, ForgeDeps} from './types.d.ts' */

/**
 * Bound cache entries retained across requests. Conditional reads revalidate
 * against the host so a revoked scope cannot produce a stale cache hit.
 * @param {ForgeDeps} deps - Current account services
 * @param {FetchLike} [fetch] - Host transport for tests
 * @returns {IssueProviderFactory} The adapter factory
 */
export const forgeProviders = (deps, fetch) => {
  /** @type {Map<string,{etag:string, data:any}>} */
  const cache = new Map();
  const host = hostDeps(deps, { fetch });

  return async project => {
    const { account, repo } = await resolveProject(deps.services, project);
    const path =
      account && repo && relativeRepository(installationBase(account), repo);
    const kind = hostKind.safeParse(account?.hostType).data;
    if (
      !account?.hasSecret ||
      account.method === 'ssh' ||
      !kind ||
      !repo ||
      account.host !== repo.host ||
      !path ||
      !validRepo(path)
    ) {
      return null;
    }
    const api = requireApi(account);
    const identity = {
      endpoint: apiIdentity(api),
      host: kind,
      domain: repo.host,
      path,
      ...(path !== repo.path ? { webPath: repo.path } : {}),
      projectId: project.id,
      connectionId: account.id,
    };
    const base =
      kind === 'gitlab'
        ? `${api}/projects/${encodeURIComponent(path)}`
        : `${api}/repos/${path}`;

    const request = forgeRequest({
      deps,
      host,
      account,
      cache,
      api,
      base,
      path,
    });
    /** @returns {number} The time */
    const now = () => deps.clock.now();

    return {
      ...bindProvider(identity, request, now),
      listOpen: listOpen.bind(null, { repo: identity, request, now }),
    };
  };
};

/**
 * Bind credential acquisition and conditional requests to a configured source.
 * @param {{deps:ForgeDeps,host:ReturnType<typeof hostDeps>,account:GitAccountRecord,cache:Map<string,{etag:string,data:any}>,api:string,base:string,path:string}} ctx - Host connection
 * @returns {ForgeRequest} The request function
 */
const forgeRequest =
  ({ deps, host, account, cache, api, base, path }) =>
  async (suffix, options = {}) => {
    const writable = options.method !== undefined;
    const permissions =
      options.permissions ?? permissionsFor(suffix, writable && !options.reads);
    const credential = await httpsToken(
      { services: deps.services, host },
      account,
      { repo: path, permissions }
    );
    const endpoint = endpointOf(api, base, suffix);
    const key = JSON.stringify([account.id, account.updatedAt, endpoint]);
    // A count comes with a fresh answer, not with a revalidated one.
    const prior = writable || options.counted ? undefined : cache.get(key);
    try {
      const response = await hostRequest(credential.apiHost.fetch, endpoint, {
        ...options,
        auth: authHeader(account, credential.token),
        etag: prior?.etag,
        verifyEndpoint: true,
      });
      const total = response.headers.get('x-total') ?? '';
      options.counted?.(Number.parseInt(total, 10));
      // Awaited before the token is revoked: nobody handles a failure
      // meanwhile, and Node ends the process on one that nobody handles.
      const data = await rememberResponse({
        cache,
        key,
        prior,
        writable,
        response,
        trim: options.trim,
        /** @param {unknown} body - Decoded remote record
         * @returns {Promise<unknown>} The body without known secrets. */
        scrub: body =>
          deps.services.secrets.scrubWithKnownSecrets(body, credential.token),
      });

      return data;
    } finally {
      if (credential.minted) {
        try {
          await revokeInstallationToken(host, api, credential.token);
        } catch {
          deps.log.warn('Could not revoke a repository-scoped issue token');
        }
      }
    }
  };

/**
 * @param {string} api - The API base
 * @param {string} base - The repository's address in it
 * @param {string} suffix - Path under the repository, under the API after
 * `/..`, or `/../graphql`, which GitHub Enterprise keeps beside its REST API
 * @returns {string} The address to ask
 */
const endpointOf = (api, base, suffix) => {
  if (suffix === '/../graphql') {
    return `${api.replace(/\/api\/v3$/, '/api')}/graphql`;
  }

  return suffix.startsWith('/../') ? api + suffix.slice(3) : base + suffix;
};

/**
 * Cache successfully revalidated bodies under connection and revision.
 * @param {{cache:Map<string,{etag:string,data:any}>,key:string,prior?:{etag:string,data:any},writable:boolean,response:HostResponse,trim?:(body:unknown)=>unknown,scrub:(body:unknown)=>Promise<unknown>}} options - Host response
 * @returns {Promise<any>} The scrubbed body, from the cache after a 304.
 */
const rememberResponse = async ({
  cache,
  key,
  prior,
  writable,
  response,
  trim,
  scrub,
}) => {
  if (response.status === 304 && prior) {
    prior.data = await scrub(prior.data);
    return prior.data;
  }
  cache.delete(key);
  if (
    !writable &&
    [403, 404].includes(response.status) &&
    !hasRateLimitMessage(response.body)
  ) {
    return null;
  }
  expectOk(response, 'Issue provider');
  const body = trim ? trim(response.body) : response.body;
  const raw = JSON.stringify(body);
  let data = null;
  if (raw && raw.length <= 512_000) {
    data = await scrub(body);
  }
  const etag = response.headers.get('etag');
  if (!writable && etag && data !== null) {
    if (cache.size >= 128) {
      cache.delete(cache.keys().next().value ?? '');
    }
    cache.set(key, { data, etag });
  }
  return data;
};

/**
 * Ask GitHub Apps for the repository permissions needed by the endpoint.
 * @param {string} suffix - Repository endpoint
 * @param {boolean} writable - External mutation
 * @returns {Record<string, string>} Installation grant scope
 */
const permissionsFor = (suffix, writable) => {
  if (writable) {
    return { issues: 'write' };
  }
  if (suffix.startsWith('/pulls')) {
    return { pull_requests: 'read' };
  }
  if (suffix.startsWith('/commits')) {
    return { contents: 'read' };
  }
  return { issues: 'read' };
};
