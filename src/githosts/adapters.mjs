import { invalid } from '#core/errors.mjs';
import { hostRequest } from '#git/http.mjs';

import { targetUrl } from './network.mjs';

/** @import { HostRequest } from '#git/http.mjs' */
/** @import { FetchLike } from '#git/types.d.ts' */
/** @import { Capability, HostKind, HostTarget } from './types.d.ts' */

/**
 * @typedef {{ repo?: string, organization?: string, id?: number, ref?: string }} Resource
 * @typedef {Partial<Record<Capability, string>>} Resources
 */

export const presets = {
  github: 'https://github.com',
  gitlab: 'https://gitlab.com',
  gitea: 'https://gitea.com',
};

/**
 * Encode each segment and reject path traversal before joining it to an API.
 * @param {string} resource - Repository namespace and name
 * @param {boolean} nested - GitLab permits nested groups
 * @returns {string} Safe path
 */
export const repoPath = (resource, nested) => {
  const segments = resource.split('/');
  if (
    segments.length < 2 ||
    (!nested && segments.length !== 2) ||
    segments.some(
      part => !/^[\w.-]{1,255}$/.test(part) || part === '.' || part === '..'
    )
  ) {
    throw invalid('Invalid git repository path');
  }
  return nested
    ? encodeURIComponent(resource)
    : segments.map(encodeURIComponent).join('/');
};

const githubResources = {
  code: 'contents',
  issues: 'issues',
  pulls: 'pulls',
  ci: 'actions/runs',
  webhooks: 'hooks',
};
const giteaResources = {
  ...githubResources,
  projects: 'milestones',
  ci: 'actions/tasks',
};
const gitlabResources = {
  code: 'repository/tree',
  issues: 'issues',
  projects: 'boards',
  pulls: 'merge_requests',
  ci: 'pipelines',
  webhooks: 'hooks',
  packages: 'packages',
};

/**
 * Build a resource URL from provider-specific path names.
 * @param {HostKind} kind - Provider
 * @param {Capability} group - Resource group
 * @param {Resource} target - Repository or organization
 * @returns {string|null} Resource URL
 */
const resourcePath = (kind, group, { repo, organization }) => {
  if (group === 'profile') {
    return '/user';
  }
  if (
    kind !== 'gitlab' &&
    (group === 'packages' || (group === 'projects' && kind === 'github'))
  ) {
    if (!organization || !/^[\w-]+$/.test(organization)) {
      return null;
    }
    if (kind === 'gitea') {
      return `/packages/${organization}`;
    }
    const root = `/orgs/${organization}`;
    return group === 'projects'
      ? `${root}/projectsV2`
      : `${root}/packages?package_type=container`;
  }
  if (!repo) {
    return null;
  }
  const { root, resources } = adapters[kind];
  const resource = /** @type {Resources} */ (resources)[group];
  return resource
    ? `${root}/${repoPath(repo, kind === 'gitlab')}/${resource}`
    : null;
};

/**
 * @typedef {object} Adapter
 * @property {string} label - Name shown beside issue numbers
 * @property {string} mark - Simple Icons slug
 * @property {string} issuePath - Web path below a repository
 * @property {string} apiPath - API prefix
 * @property {string} discovery - Public server endpoint
 * @property {string} repositories - Account repository listing
 * @property {string} organizations - Account organization listing
 * @property {string} loginKey - Account identity field
 * @property {string} pathKey - Repository path field
 * @property {string} root - Repository routing prefix
 * @property {Resources} resources - Supported read operations by capability
 * @property {{ code:string, token:string } | null} device - Device flow paths
 */

export const adapters = /** @satisfies {Record<HostKind, Adapter>} */ ({
  github: {
    label: 'GitHub',
    mark: 'github',
    issuePath: 'issues',
    apiPath: '/api/v3',
    discovery: '/meta',
    repositories: '/user/repos',
    organizations: '/user/orgs',
    loginKey: 'login',
    pathKey: 'full_name',
    root: '/repos',
    resources: githubResources,
    device: { code: '/login/device/code', token: '/login/oauth/access_token' },
  },
  gitlab: {
    label: 'GitLab',
    mark: 'gitlab',
    issuePath: '-/issues',
    apiPath: '/api/v4',
    discovery: '/version',
    repositories: '/projects?membership=true',
    organizations: '/groups',
    loginKey: 'username',
    pathKey: 'path_with_namespace',
    root: '/projects',
    resources: gitlabResources,
    device: { code: '/oauth/authorize_device', token: '/oauth/token' },
  },
  gitea: {
    label: 'Gitea',
    mark: 'gitea',
    issuePath: 'issues',
    apiPath: '/api/v1',
    discovery: '/version',
    repositories: '/user/repos',
    organizations: '/user/orgs',
    loginKey: 'login',
    pathKey: 'full_name',
    root: '/repos',
    resources: giteaResources,
    device: null,
  },
});

/**
 * @param {HostKind} kind - Account provider
 * @param {string} repository - Checked repository web address, including the installation prefix
 * @param {string} key - Validated issue number
 * @returns {string} The same address for published and imported issues
 */
export const issueUrl = (kind, repository, key) =>
  `${repository}/${adapters[kind].issuePath}/${key}`;

/**
 * Normalize a host installation URL and derive its API origin.
 * @param {HostTarget} target - Host and URL
 * @returns {{baseUrl:string, apiUrl:string, host:string, cloud:boolean}} URLs
 */
export const targetOf = ({ kind, baseUrl }) => {
  const parsed = targetUrl(baseUrl);
  const base = parsed.href.replace(/\/+$/, '');
  const cloud = base === presets[kind];
  return {
    baseUrl: base,
    apiUrl:
      kind === 'github' && cloud
        ? 'https://api.github.com'
        : base + adapters[kind].apiPath,
    host: parsed.host,
    cloud,
  };
};

/**
 * Call one known adapter endpoint.
 * @param {FetchLike} fetch - Guarded host transport
 * @param {HostTarget} target - Installation
 * @param {string} path - Adapter resource
 * @param {HostRequest} [options] - HTTP request and credential
 * @returns {ReturnType<typeof hostRequest>} Response
 */
export const callHost = (fetch, target, path, options) => {
  const { apiUrl, cloud } = targetOf(target);
  const version = target.kind === 'github' && cloud ? '2026-03-10' : undefined;
  return hostRequest(fetch, apiUrl + path, {
    ...options,
    headers: version
      ? { ...options?.headers, 'x-github-api-version': version }
      : options?.headers,
    ...(options?.token && !options.auth && target.kind === 'gitea'
      ? { auth: `token ${options.token}` }
      : {}),
  });
};

/**
 * Look up a user by their provider username.
 * @param {FetchLike} fetch - Guarded host transport
 * @param {HostTarget} target - Installation
 * @param {{login:string,token:string}} identity - User lookup
 * @returns {ReturnType<typeof callHost>} Provider response
 */
export const lookupHostUser = (fetch, target, { login, token }) => {
  if (!/^[a-z0-9_][a-z0-9_.-]{0,254}$/iu.test(login)) {
    throw invalid('Invalid git host username');
  }
  const name = encodeURIComponent(login);
  const path =
    target.kind === 'gitlab' ? `/users?username=${name}` : `/users/${name}`;
  return callHost(fetch, target, path, { token });
};

/**
 * List resources or create a resource with a provider-specific request body.
 * @param {FetchLike} fetch - Guarded host transport
 * @param {HostTarget} target - Installation
 * @param {{token:string,auth?:string,group:Capability,resource:Resource,body?:unknown}} call - Resource and credential
 * @returns {ReturnType<typeof callHost>} Provider response
 */
export const hostOperation = (
  fetch,
  target,
  { token, auth, group, resource, body }
) => {
  const path = resourcePath(target.kind, group, resource);
  if (
    !path ||
    (body !== undefined &&
      !['issues', 'pulls', 'projects', 'webhooks'].includes(group))
  ) {
    throw invalid('This host does not support the requested operation');
  }
  return callHost(fetch, target, path, {
    token,
    auth,
    ...(body === undefined ? {} : { method: 'POST', body }),
  });
};
