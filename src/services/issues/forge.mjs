import { createHash } from 'node:crypto';

import { httpsToken } from '#git/credentials.mjs';
import { resolveProject } from '#git/grant.mjs';
import { hostDeps } from '#git/host-deps.mjs';
import {
  apiBase,
  authHeader,
  requireApi,
  installationBase,
  relativeRepository,
} from '#git/hosts.mjs';
import { expectOk, hostRequest } from '#git/http.mjs';
import { revokeInstallationToken } from '#git/minting.mjs';

import { bindProvider } from './forge-items.mjs';
import { hostKind, validRepo } from './references.mjs';

/** @import {IssueProviderFactory, ForgeRequest, ForgeDeps} from './types.d.ts' */

/**
 * Bound cache entries retained across requests. Conditional reads revalidate
 * against the host so a revoked scope cannot produce a stale cache hit.
 * @param {ForgeDeps} deps - Current account services
 * @param {import('#git/types.d.ts').FetchLike} [fetch] - Host transport for tests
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
      ...endpointOf(account, api),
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
    return bindProvider(identity, request, () => deps.clock.now());
  };
};

/**
 * Tell a saved link apart from one made against another API installation. The
 * host's standard API needs no mark; others are kept as a digest so the
 * configured address is not exposed.
 * @param {import('#git/types.d.ts').GitAccountRecord} account - Connection
 * @param {string} api - Its API base
 * @returns {{endpoint?:string}} Identity fields
 */
const endpointOf = (account, api) =>
  api === apiBase({ ...account, apiUrl: null })
    ? {}
    : { endpoint: createHash('sha256').update(api).digest('hex') };

/**
 * Bind credential acquisition and conditional requests to a configured source.
 * @param {{deps:ForgeDeps,host:ReturnType<typeof hostDeps>,account:import('#git/types.d.ts').GitAccountRecord,cache:Map<string,{etag:string,data:any}>,api:string,base:string,path:string}} ctx - Host connection
 * @returns {ForgeRequest} The request function
 */
const forgeRequest =
  ({ deps, host, account, cache, api, base, path }) =>
  async (suffix, options = {}) => {
    const writable = options.method !== undefined;
    const permissions = permissionsFor(suffix, writable);
    const credential = await httpsToken(
      { services: deps.services, host },
      account,
      { repo: path, permissions }
    );
    const endpoint = suffix.startsWith('/../')
      ? api + suffix.slice(3)
      : base + suffix;
    const key = JSON.stringify([account.id, account.updatedAt, endpoint]);
    const prior = writable ? undefined : cache.get(key);
    try {
      const response = await hostRequest(credential.apiHost.fetch, endpoint, {
        ...options,
        auth: authHeader(account, credential.token),
        etag: prior?.etag,
        verifyEndpoint: true,
      });
      return rememberResponse({
        cache,
        key,
        prior,
        writable,
        response,
        /** @param {unknown} body - Decoded remote record */
        scrub: body =>
          deps.services.secrets.scrubWithKnownSecrets(body, credential.token),
      });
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
 * Cache successfully revalidated bodies under connection and revision.
 * @param {{cache:Map<string,{etag:string,data:any}>,key:string,prior?:{etag:string,data:any},writable:boolean,response:import('#git/http.mjs').HostResponse,scrub:(body:unknown)=>Promise<unknown>}} options - Host response
 */
const rememberResponse = async ({
  cache,
  key,
  prior,
  writable,
  response,
  scrub,
}) => {
  if (response.status === 304 && prior) {
    prior.data = await scrub(prior.data);
    return prior.data;
  }
  cache.delete(key);
  if (!writable && [403, 404].includes(response.status)) {
    return null;
  }
  expectOk(response, 'Issue provider');
  const raw = JSON.stringify(response.body);
  let data = null;
  if (raw && raw.length <= 512_000) {
    data = await scrub(response.body);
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
