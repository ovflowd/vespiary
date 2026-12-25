import { invalid } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { checkedLogin, githubExpiry } from '#git/hosts.mjs';
import { hostRequest } from '#git/http.mjs';

import { adapters, callHost, hostOperation, targetOf } from './adapters.mjs';
import { authMethods, capability, permissions } from './catalogue.mjs';

/** @import { FetchLike } from '#git/types.d.ts' */
/** @import { AuthKind, Capability, Grant, HostTarget, Inspection, Level, Selection } from './types.d.ts' */

/**
 * Parse a host grant list and discard unknown credential-shaped fields.
 * @param {unknown} source - Host response
 * @param {string} token - Credential to mask
 * @returns {string[] | null} Scopes or unsupported introspection
 */
export const parseScopes = (source, token) => {
  if (typeof source !== 'string' && !Array.isArray(source)) {
    return null;
  }
  const values = typeof source === 'string' ? source.split(/[\s,]+/) : source;
  return [
    ...new Set(
      values.filter(
        value =>
          typeof value === 'string' &&
          /^[a-z\d_:-]{1,80}$/i.test(value) &&
          !value.includes(token) &&
          scrubText(value, Infinity, token) === value
      )
    ),
  ];
};

/**
 * Report supported capabilities and sign-ins on the detected installation.
 * @param {HostTarget} target - Host
 * @param {string|null} version - Reported server version
 * @returns {{capabilities:Capability[],auth:AuthKind[]}} Available features
 */
const available = (target, version) => {
  const { kind } = target;
  const methods = /** @type {AuthKind[]} */ ([...authMethods[kind]]);
  const [major, minor] = version?.split('.').slice(0, 2).map(Number) ?? [];
  if (kind === 'gitea' && !(major === 1 && minor >= 23)) {
    methods.splice(methods.indexOf('oauth'), 1);
  }
  if (
    kind === 'gitlab' &&
    major &&
    (major < 17 || (major === 17 && minor < 9))
  ) {
    methods.splice(methods.indexOf('device'), 1);
  }
  const capabilities = capability.options.filter(
    group =>
      group === 'profile' ||
      kind === 'github' ||
      Object.hasOwn(adapters[kind].resources, group) ||
      group === 'packages'
  );
  return { capabilities, auth: methods };
};

/**
 * Report service availability before a credential is entered.
 * @param {FetchLike} fetch - Guarded transport
 * @param {HostTarget} target - Host and base URL
 * @returns {Promise<{reachable:boolean,tls:'verified'|'unverified',version:string|null,status:number|null,capabilities:Capability[],auth:AuthKind[]}>} Discovery result
 */
export const discover = async (fetch, target) => {
  const adapter = adapters[target.kind];
  try {
    const response = await callHost(fetch, target, adapter.discovery);
    const raw =
      response.headers.get('x-github-enterprise-version') ??
      response.body?.version;
    const version =
      typeof raw === 'string' && /^\d[\w.+-]{0,63}$/.test(raw) ? raw : null;
    return {
      reachable: [200, 401, 403].includes(response.status),
      tls: 'verified',
      version,
      ...available(target, version),
      status: response.status,
    };
  } catch {
    return {
      reachable: false,
      tls: 'unverified',
      version: null,
      status: null,
      capabilities: [],
      auth: [],
    };
  }
};

/**
 * GitHub fine-grained and App tokens use probes in place of OAuth scope headers.
 * @param {HostTarget} target - Provider
 * @param {AuthKind} auth - Sign-in method
 * @param {string} token - Credential
 * @returns {boolean} Whether OAuth scope headers can represent this credential
 */
const reportsScopes = (target, auth, token) =>
  !['fine-grained', 'app'].includes(auth) &&
  !(target.kind === 'github' && token.startsWith('ghu_'));

/**
 * Read the host's self-reported scopes and expiry.
 * @param {FetchLike} fetch - Guarded transport
 * @param {HostTarget} target - Host and base
 * @param {{auth:AuthKind,token:string,identity:import('#git/http.mjs').HostResponse}} input - Credential and identity response
 * @returns {Promise<{scopes:string[]|null,expiresAt:number|null}>} Reported grants
 */
const tokenInfo = async (fetch, target, { auth, token, identity }) => {
  if (target.kind !== 'gitlab') {
    const raw = reportsScopes(target, auth, token)
      ? (identity.headers.get('x-oauth-scopes') ??
        identity.headers.get('x-token-scopes'))
      : null;
    return {
      scopes: parseScopes(raw, token),
      expiresAt: githubExpiry(
        identity.headers.get('github-authentication-token-expiration')
      ),
    };
  }
  const { baseUrl } = targetOf(target);
  const result = await (
    auth === 'device'
      ? hostRequest(fetch, `${baseUrl}/oauth/token/info`, { token })
      : callHost(fetch, target, '/personal_access_tokens/self', { token })
  ).catch(() => null);
  const info = result?.status === 200 ? result.body : null;
  const date = info?.expires_at;
  const expiration =
    typeof date === 'string' && /^\d{4}-\d\d-\d\d$/.test(date)
      ? Date.parse(`${date}T00:00:00Z`)
      : Number.NaN;
  return {
    scopes: parseScopes(info?.scopes ?? info?.scope, token),
    expiresAt: Number.isFinite(expiration) ? expiration : null,
  };
};

/**
 * Account for scopes that imply another scope.
 * @param {HostTarget['kind']} kind - Provider
 * @param {string[]} scopes - Reported scopes
 * @param {string} wanted - Required scope
 * @returns {boolean} Whether the scope was confirmed
 */
export const covers = (kind, scopes, wanted) => {
  if (scopes.includes(wanted)) {
    return true;
  }
  if (kind === 'gitlab') {
    return (
      (['read_api', 'read_repository', 'write_repository'].includes(wanted) &&
        scopes.includes('api')) ||
      (wanted === 'read_repository' && scopes.includes('write_repository'))
    );
  }
  if (kind === 'gitea') {
    return (
      scopes.includes('all') ||
      (wanted.startsWith('read:') &&
        scopes.includes(wanted.replace('read:', 'write:')))
    );
  }
  const implied = {
    'read:project': ['project'],
    'read:repo_hook': ['admin:repo_hook', 'write:repo_hook', 'repo'],
    'admin:repo_hook': ['repo'],
    'read:org': ['admin:org', 'write:org'],
  };
  return (
    implied[/** @type {keyof typeof implied} */ (wanted)]?.some(scope =>
      scopes.includes(scope)
    ) ?? false
  );
};

/** @typedef {{ count:number|null, sample:any, failure?:"missing"|"unverified" }} Listing */

/**
 * Determine whether a provider supplied a continuation marker.
 * @param {import('#git/http.mjs').HostResponse} response - Page of results
 * @returns {boolean} Whether another page may exist
 */
const hasMore = ({ headers, body }) =>
  body.length >= 30 ||
  Boolean(
    headers.get('link')?.includes('rel="next"') || headers.get('x-next-page')
  );

/** @param {any} item - A repository from a host response
 * @returns {boolean} Whether it requires authenticated access */
const privateRepo = item =>
  item?.private === true || item?.visibility === 'private';

/** @param {Headers} headers - Pagination headers
 * @returns {number|null} Reported total */
const listingTotal = headers => {
  const total = headers.get('x-total') ?? headers.get('x-total-count');
  return total && /^\d{1,9}$/.test(total) ? Number(total) : null;
};

/** @param {any} sample - Sample from an earlier page
 * @param {any[]} items - Current page
 * @param {boolean} preferPrivate - Look past public samples
 * @returns {any} The representative item */
const listingSample = (sample, items, preferPrivate) =>
  sample === undefined || (preferPrivate && !privateRepo(sample))
    ? (items.find(privateRepo) ?? sample ?? items[0])
    : sample;

/** @param {import('#git/http.mjs').HostResponse} result - Current page
 * @param {number|null} total - Reported total
 * @param {number} count - Items seen so far
 * @param {boolean} needsPrivate - Whether a private sample is still sought
 * @returns {boolean} Whether the listing can stop */
const listingComplete = (result, total, count, needsPrivate) =>
  total === null
    ? !hasMore(result)
    : !needsPrivate || count >= total || result.body.length === 0;

/**
 * Read a bounded number of pages without following host-supplied links.
 * @param {FetchLike} fetch - Guarded transport
 * @param {HostTarget} target - Host and base URL
 * @param {string} path - Adapter list URL
 * @param {{token:string,auth?:string}} credential - API authorization
 * @returns {Promise<Listing>} Total when known and one representative resource
 */
const listing = async (fetch, target, path, credential) => {
  const preferPrivate = path === adapters[target.kind].repositories;
  let count = 0;
  let totalCount = null;
  let sample;
  for (let page = 1; page <= 10; page += 1) {
    const query = new URLSearchParams({
      page: String(page),
      [target.kind === 'gitea' ? 'limit' : 'per_page']: '30',
    });
    const result = await callHost(
      fetch,
      target,
      `${path}${path.includes('?') ? '&' : '?'}${query}`,
      credential
    ).catch(() => null);
    if (result?.status !== 200 || !Array.isArray(result.body)) {
      return {
        count: totalCount,
        sample,
        failure: result && permissionDenied(result) ? 'missing' : 'unverified',
      };
    }
    sample = listingSample(sample, result.body, preferPrivate);
    count += result.body.length;
    totalCount = listingTotal(result.headers) ?? totalCount;
    if (
      listingComplete(
        result,
        totalCount,
        count,
        preferPrivate && !privateRepo(sample)
      )
    ) {
      return { count: totalCount ?? count, sample };
    }
  }
  return { count: totalCount, sample };
};

/**
 * Is an API response explicit about denied access?
 * @param {import('#git/http.mjs').HostResponse} response - Provider response
 * @returns {boolean} Whether the credential was denied
 */
export const permissionDenied = ({ status, body, headers }) =>
  (status === 403 &&
    headers.get('x-ratelimit-remaining') !== '0' &&
    !headers.has('retry-after') &&
    (typeof body?.message !== 'string' || !/rate limit/i.test(body.message))) ||
  (status >= 400 &&
    (body?.error === 'insufficient_scope' ||
      /\binsufficient_scope\b/.test(headers.get('www-authenticate') ?? '')));

/**
 * Inspect one requested capability by report or by a harmless read.
 * @param {FetchLike} fetch - Guarded transport
 * @param {HostTarget} target - Host
 * @param {{auth:AuthKind, credential:{token:string,auth?:string}, scopes:string[]|null, orgs:Listing, repo?:string, organization?:string}} context - Evidence
 * @param {{group:Capability,access:Level}} requested - Capability and requested level
 * @returns {Promise<Grant>} Result
 */
const check = async (fetch, target, context, { group, access }) => {
  const { auth, credential, scopes, repo, organization } = context;
  const expected = permissions(target.kind, auth, group, access);
  if (group === 'profile' && (context.orgs.failure || !scopes)) {
    return {
      capability: group,
      access,
      source: 'probe',
      status: context.orgs.failure ?? 'granted',
    };
  }
  if (scopes && expected.length) {
    return {
      capability: group,
      access,
      source: 'reported',
      status: expected.every(name => covers(target.kind, scopes, name))
        ? 'granted'
        : 'missing',
    };
  }
  const response = await Promise.resolve()
    .then(() =>
      hostOperation(fetch, target, {
        ...credential,
        group,
        resource: { repo, organization },
      })
    )
    .catch(() => null);
  let status = /** @type {Grant['status']} */ ('unverified');
  if (response && permissionDenied(response)) {
    status = 'missing';
  }
  if (response?.status === 200 && repo) {
    if (access === 'write') {
      return {
        capability: group,
        access,
        source: 'probe',
        status,
        readVerified: true,
      };
    }
    status = 'granted';
  }
  return { capability: group, access, source: 'probe', status };
};

/**
 * Verify the identity before storing or reporting any grant.
 * @param {import('#git/http.mjs').HostResponse} identity - Identity response
 * @param {HostTarget} target - Host
 * @param {string} token - Credential to mask
 * @returns {string} Verified account name
 */
const inspectedLogin = (identity, target, token) => {
  if (identity.status !== 200) {
    throw invalid(
      `Git host did not verify the credential (HTTP ${identity.status})`,
      {
        credentialRejected:
          identity.status === 401 || permissionDenied(identity),
      }
    );
  }
  return checkedLogin(
    identity.body?.[adapters[target.kind].loginKey],
    token,
    target.kind === 'github' ? 'gitea' : target.kind
  );
};

/**
 * Verify a candidate or refresh a connection's grant report.
 * @param {FetchLike} fetch - Guarded transport
 * @param {HostTarget} target - Host and base URL
 * @param {{auth:AuthKind,token:string,selection:Selection,now:number}} input - Credential and desired access
 * @returns {Promise<Inspection>} Redacted inspection
 */
export const inspect = async (
  fetch,
  target,
  { auth, token, selection, now }
) => {
  const adapter = adapters[target.kind];
  const credential = {
    token,
    auth:
      target.kind === 'gitea' && auth === 'oauth'
        ? `Bearer ${token}`
        : undefined,
  };
  const identity = await callHost(fetch, target, '/user', credential);
  const login = inspectedLogin(identity, target, token);
  const [info, repos, orgs] = await Promise.all([
    tokenInfo(fetch, target, { auth, token, identity }),
    listing(fetch, target, adapter.repositories, credential),
    listing(fetch, target, adapter.organizations, credential),
  ]);
  const sample = repos.sample;
  const path = sample?.[adapter.pathKey];
  const isPrivate = privateRepo(sample);
  const publicWrite = auth === 'fine-grained' && sample?.private === false;
  const organization = orgs.sample?.login ?? orgs.sample?.path;
  const grants = await Promise.all(
    capability.options.flatMap(group => {
      const access = selection[group];
      // A public read can support confirmed writes but cannot prove a read grant.
      const probe = isPrivate || (publicWrite && access === 'write');
      return access
        ? [
            check(
              fetch,
              target,
              {
                auth,
                credential,
                scopes: info.scopes,
                orgs,
                repo: probe ? path : undefined,
                organization,
              },
              { group, access }
            ),
          ]
        : [];
    })
  );
  return {
    login,
    ...info,
    verifiedAt: now,
    repositories: repos.count,
    organizations: orgs.count,
    grants,
  };
};
