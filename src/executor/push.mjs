import { matchesGlob } from 'node:path';

import { conflict, unavailable } from '#core/errors.mjs';
import { hasRateLimitMessage } from '#git/github-rate-limit.mjs';
import { authHeader, relativeRepository } from '#git/hosts.mjs';
import { canAskAgain, HostHttpError, hostRequest } from '#git/http.mjs';
import { parseRemote } from '#git/remote.mjs';
import { assertJobBranch, protectedRefMatcher } from '#services/job-branch.mjs';
import { guardedFetch } from '#src/githosts/network.mjs';

/** @import {GitOptions, WorkspaceContext} from './types.d.ts' */

/** The remote may already have changed. Never retry or roll back automatically. */
export class PushSecurityError extends Error {}

/** Not every host tells an alias of a protected branch from a branch that only
 * points to the same commit, so neither is ever pushed to. */
export const SHARED_TIP =
  'push refused: destination shares a protected branch commit and may be symbolic';

const protocol = ['-c', 'protocol.version=2'];

/**
 * @param {string} refs - Git's symbolic and resolved refs
 * @param {string} destination - Full destination ref
 * @param {(ref: string) => boolean} isProtected - Matches protected branch refs
 */
const inspectTips = (refs, destination, isProtected) => {
  const protectedTips = new Set();
  const protectedRefs = new Set();
  let error = null;
  let expected = '';
  for (const line of refs.split('\n')) {
    const [value, name] = line.split('\t');
    if (name === 'HEAD' || (name && isProtected(name))) {
      protectedTips.add(value);
      protectedRefs.add(line);
    }
    if (name !== destination) {
      continue;
    }
    if (value.startsWith('ref: ')) {
      error = 'push skipped: symbolic remote branch';
      continue;
    }
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) || expected) {
      error = 'push skipped: ambiguous remote branch';
    }
    expected = value;
  }
  return {
    expected,
    error,
    protectedRefs,
    protectedTip: protectedTips.has(expected),
  };
};

/**
 * A login or host that fails here says nothing about the branch, so the same
 * push can work later. Git gives no reason for a server without protocol v2.
 * @param {Error} error - Failed advertisement
 * @returns {null} The server answered without usable refs
 */
const unadvertised = error => {
  if (error.message === 'git transport failed: rejected') {
    return null;
  }
  throw /^git transport failed: (?:authentication failed|network error|certificate not trusted)/.test(
    error.message
  )
    ? unavailable(error.message, error)
    : error;
};

/**
 * @param {{observe?:import('#git/branches/ownership.mjs').Observer,url:string,ref:string,branchRules:string[],context:Pick<WorkspaceContext,'run'>}} target - Verified destination
 * @param {GitOptions} pushOptions - Private transport
 * @param {string[]} args - Hardened Git options
 */
export const inspectBranch = async (target, pushOptions, args) => {
  const { url: remote, ref: destination, branchRules, context } = target;
  const branch = destination.slice('refs/heads/'.length);
  /**
   * Unfiltered v2 ls-refs requests symrefs for all refs. The empty server
   * option makes a downgrade fail closed. Dangling aliases may still be hidden.
   */
  const advertise = () =>
    context.run(
      [
        ...protocol,
        ...args,
        'ls-remote',
        '--symref',
        '--server-option=',
        '--',
        remote,
      ],
      pushOptions
    );
  const refs = await advertise().catch(unadvertised);
  const head = refs && /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(refs);
  if (!refs || !head) {
    return 'push skipped: cannot verify symbolic refs and remote default. Enable Git protocol v2 with server-option and server-side branch protection';
  }
  const rules = [...branchRules, head[1]];
  if (branch === head[1]) {
    throw conflict('push refused: default remote branch');
  }
  assertJobBranch(branch, rules);
  const isProtected = protectedRefMatcher(rules);
  const tips = inspectTips(refs, destination, isProtected);
  await target.observe?.(branch, tips.expected || null);
  if (tips.error) {
    return tips.error;
  }
  const { expected, protectedTip } = tips;
  if (expected && protectedTip) {
    throw conflict(SHARED_TIP, { tip: expected });
  }
  return {
    destination,
    expected,
    advertise,
    isProtected,
    protectedRefs: tips.protectedRefs,
  };
};

/**
 * Check protected refs first, even if the destination is itself symbolic or
 * the connection failed after receive-pack updated the server.
 * @param {Exclude<Awaited<ReturnType<typeof inspectBranch>>, string>} before - Preflight
 * @param {string} commit - Pushed object
 * @param {boolean} accepted - Whether push reported success
 */
export const verifyCreation = async (before, commit, accepted) => {
  const { destination, isProtected, protectedRefs } = before;
  const refs = await before.advertise().catch(() => null);
  const after = inspectTips(refs ?? '', destination, isProtected);
  const changed = protectedRefs.symmetricDifference(after.protectedRefs);
  let reason;
  if (!refs) {
    reason = 'cannot verify remote refs';
  } else if (changed.size) {
    const names = new Set([...changed].map(line => line.split('\t')[1]));
    reason = `protected refs changed: ${[...names].join(', ')}`;
  } else if (accepted && (after.error || after.expected !== commit)) {
    reason = 'cannot verify an independent branch at the pushed commit';
  } else {
    return;
  }
  throw new PushSecurityError(
    `SECURITY ALERT: ${reason} after creating ${destination} at ${commit}. Inspect the remote immediately. No rollback attempted.`
  );
};

/** GraphQL reports a rate limit in an answer with status 200.
 * @param {import('#git/http.mjs').HostResponse} response - Failed request */
const isLimited = ({ body }) =>
  Array.isArray(body?.errors) &&
  body.errors.some(
    (/** @type {any} */ error) =>
      error?.type === 'RATE_LIMITED' || hasRateLimitMessage(error)
  );

/**
 * A public repository shows its refs without a login, so a login that stopped
 * working can fail here first.
 * @param {string} branch - Unqualified ref
 * @param {import('#git/http.mjs').HostResponse} [response] - Failed request
 * @returns {Error} Refuse ambiguous answers without including host data.
 */
const unknownProtection = (branch, response) => {
  const reason = `cannot verify branch protection for ${branch}`;
  if (response && isLimited(response)) {
    return unavailable(`${reason}: the Git host limits requests`);
  }
  return response &&
    (response.status === 401 ||
      canAskAgain(new HostHttpError(response, reason)))
    ? unavailable(`${reason}: HTTP ${response.status}`)
    : conflict(`push refused: ${reason}`);
};

/**
 * @param {string} branch - Unqualified ref
 * @returns {(error: unknown) => never} Refuse without an answer, for now if
 * the host can still give one
 */
const noAnswer = branch => error => {
  throw canAskAgain(error)
    ? unavailable(
        `cannot verify branch protection for ${branch}: the Git host did not answer`,
        error
      )
    : unknownProtection(branch);
};

/**
 * A branch GET cannot distinguish an absent branch from hidden access.
 * @param {import('#git/http.mjs').HostResponse} response - Rules applying to new branches
 * @param {string} type - Provider
 * @param {string} branch - Unqualified ref
 */
const creationProtected = ({ body, headers }, type, branch) => {
  if (
    !Array.isArray(body) ||
    body.length >= 100 ||
    headers.get('x-next-page') ||
    headers.get('link')?.includes('rel="next"')
  ) {
    throw unknownProtection(branch);
  }
  if (type === 'github') {
    return body.length > 0;
  }
  return body.some(rule => {
    const name =
      type === 'gitea' ? rule?.rule_name || rule?.branch_name : rule?.name;
    if (
      typeof name !== 'string' ||
      !name ||
      (type === 'gitea' && /[^-\w./*]/.test(name))
    ) {
      throw unknownProtection(branch);
    }
    const pattern = name
      .split('*')
      .map(part => RegExp.escape(part))
      .join('.*');
    return new RegExp(`^${pattern}$`).test(branch);
  });
};

/** @typedef {{url:string,branch:string,exists:boolean,observe?:import('#git/branches/ownership.mjs').Observer,protection?:import('#git/types.d.ts').PushProject['protection'],account?:import('#git/types.d.ts').Transport|null}} ProtectionTarget */

/** @param {ProtectionTarget} target - Verified push destination */
const protectionEndpoint = ({ url, branch, exists, protection, account }) => {
  const repo = parseRemote(url);
  if (!repo) {
    return null;
  }
  const path = relativeRepository(
    protection?.baseUrl ?? `https://${repo.host}`,
    repo
  );
  if (
    !protection?.api ||
    !account ||
    account.host !== repo.host ||
    protection.type === 'generic' ||
    !path ||
    !path
      .split('/')
      .every(part => /^[-.\w]+$/.test(part) && !['.', '..'].includes(part))
  ) {
    throw unknownProtection(branch);
  }
  const { type } = protection;
  const gitlab = type === 'gitlab';
  const base = gitlab
    ? `${protection.api}/projects/${encodeURIComponent(path)}`
    : `${protection.api}/repos/${path}`;
  const name = encodeURIComponent(branch);
  const creation = {
    github: `/rules/branches/${name}`,
    gitlab: '/protected_branches?per_page=100',
    gitea: '/branch_protections',
  };
  let suffix = creation[type];
  if (exists) {
    suffix = `${gitlab ? '/repository' : ''}/branches/${name}`;
  }
  return {
    type,
    path,
    api: base + suffix,
    token: account.kind === 'https' ? account.password : null,
  };
};

/**
 * GitHub's rules endpoint excludes classic protections. Fail closed on
 * partial GraphQL data and syntax outside the supported fnmatch subset.
 * @param {ProtectionTarget} target - Proposed branch
 * @param {string} path - Provider-relative repository
 * @param {import('#git/types.d.ts').FetchLike} fetchFn - Host client
 * @param {string|null} token - Daemon credential
 */
const classicProtection = async (
  { branch, protection },
  path,
  fetchFn,
  token
) => {
  const parts = path.split('/');
  if (!protection?.api || parts?.length !== 2 || !token) {
    throw unknownProtection(branch);
  }
  const [owner, name] = parts;
  const api = `${protection.api.replace(/\/v3$/, '')}/graphql`;
  const response = await hostRequest(fetchFn, api, {
    token,
    verifyEndpoint: true,
    method: 'POST',
    body: {
      query: `query($owner:String!, $name:String!) {
      repository(owner:$owner,name:$name) {
        branchProtectionRules(first:100) { nodes { pattern } pageInfo { hasNextPage } }
      }
    }`,
      variables: { owner, name },
    },
  }).catch(noAnswer(branch));
  return matchesClassic(response, branch);
};

/**
 * @param {import('#git/http.mjs').HostResponse} response - Classic protections
 * @param {string} branch - Proposed name
 */
const matchesClassic = (response, branch) => {
  const rules = response.body?.data?.repository?.branchProtectionRules;
  if (
    response.status !== 200 ||
    response.body.errors ||
    rules?.pageInfo?.hasNextPage !== false ||
    !Array.isArray(rules.nodes)
  ) {
    throw unknownProtection(branch, response);
  }
  return rules.nodes.some((/** @type {any} */ node) => {
    const pattern = node?.pattern;
    if (
      typeof pattern !== 'string' ||
      !pattern ||
      /[{}\\!()]/.test(pattern) ||
      pattern.includes('[[:')
    ) {
      throw unknownProtection(branch);
    }
    return pattern === '*' || matchesGlob(branch, pattern);
  });
};

/**
 * A not-found response while inspecting an existing ref also ends ownership.
 * @param {ProtectionTarget} target - Advertised destination
 * @param {import('#git/http.mjs').HostResponse} response - Branch lookup
 */
const existingProtection = async (target, response) => {
  const { branch } = target;
  if (response.status === 404) {
    await target.observe?.(branch, null);
  }
  if (response.status !== 200 || response.body?.name !== branch) {
    throw unknownProtection(branch, response);
  }
  const { commit, protected: protectedBranch } = response.body;
  if (commit) {
    await target.observe?.(branch, commit.sha ?? commit.id ?? null);
  }
  return protectedBranch;
};

/**
 * Verify the exact remote ref even for accounts allowed to bypass protection.
 * @param {ProtectionTarget} target - Verified push destination
 * @param {import('#git/types.d.ts').FetchLike} [fetchFn] - Host client override
 */
export const checkProtection = async (
  target,
  fetchFn = guardedFetch(target.protection?.allowList ?? [])
) => {
  const { exists, branch } = target;
  const endpoint = protectionEndpoint(target);
  if (!endpoint) {
    return;
  }
  const { type, path, token, api } = endpoint;
  const response = await hostRequest(fetchFn, api, {
    auth: token
      ? authHeader({ hostType: type, method: target.protection?.method }, token)
      : undefined,
    verifyEndpoint: true,
  }).catch(noAnswer(branch));
  let protectedBranch;
  if (exists) {
    protectedBranch = await existingProtection(target, response);
  } else {
    if (response.status !== 200) {
      throw unknownProtection(branch, response);
    }
    protectedBranch = creationProtected(response, type, branch);
    if (type === 'github' && !protectedBranch) {
      protectedBranch = await classicProtection(target, path, fetchFn, token);
    }
  }
  if (typeof protectedBranch !== 'boolean') {
    throw unknownProtection(branch);
  }
  if (protectedBranch) {
    throw conflict(
      `push refused: host protects the destination branch ${branch}. Check the repository branch rules before retrying.`
    );
  }
};
