import { matchesGlob } from 'node:path';

import { conflict, unavailable } from '#core/errors.mjs';
import { hasRateLimitMessage } from '#git/github-rate-limit.mjs';
import { authHeader, relativeRepository } from '#git/hosts.mjs';
import { canAskAgain, HostHttpError, hostRequest } from '#git/http.mjs';
import { parseRemote } from '#git/remote.mjs';
import { assertJobBranch, protectedRefMatcher } from '#services/job-branch.mjs';
import { guardedFetch } from '#src/githosts/network.mjs';

import { githubPushRule } from './github-push-rule.mjs';

/** @import {FetchLike} from '#git/types.d.ts' */
/** @import {HostResponse} from '#git/http.mjs' */
/** @import {GitOptions, ProtectionTarget,VerifiedRef} from './types.d.ts' */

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
 * @returns {{ expected: string; error: string | null; protectedRefs: Set<string>; protectedTip: boolean; }}
 * The expected tip, protected refs, and any discovery error.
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
 * @param {VerifiedRef} target - Verified destination
 * @param {GitOptions} pushOptions - Private transport
 * @param {string[]} args - Hardened Git options
 * @returns {Promise<string | { refs:string, destination: string; expected: string; advertise: () => Promise<string>; isProtected: (ref: string) => boolean; protectedRefs: Set<string>; }>}
 * A verified push target, or the reason the push must be skipped.
 */
export const inspectBranch = async (target, pushOptions, args) => {
  const { url: remote, ref: destination, branchRules, context } = target;
  const branch = destination.slice('refs/heads/'.length);
  /**
   * Unfiltered v2 ls-refs requests symrefs for all refs. The empty server
   * option makes a downgrade fail closed. Dangling aliases may still be hidden.
   * @returns {Promise<string>}
   * The advertisement from which the default and symbolic refs can be checked.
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
  if (tips.expected && tips.protectedTip) {
    throw conflict(SHARED_TIP, { tip: tips.expected });
  }
  return {
    refs,
    destination,
    expected: tips.expected,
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
 * @param {HostResponse} response - Failed request
 * @returns {boolean}
 * True when the response includes a rate-limit classification.
 */
const isLimited = ({ body }) =>
  Array.isArray(body?.errors) &&
  body.errors.some(
    (/** @type {{type?:unknown,message?:unknown}|null} */ error) =>
      error?.type === 'RATE_LIMITED' || hasRateLimitMessage(error)
  );

/**
 * A public repository shows its refs without a login, so a login that stopped
 * working can fail here first.
 * @param {string} branch - Unqualified ref
 * @param {HostResponse} [response] - Failed request
 * @returns {Error} Refuse ambiguous answers without including host data.
 */
const unknownProtection = (branch, response) => {
  // Keep the cause first. A branch containing "key" followed by a colon
  // looks like a credential assignment and redaction consumes the next word.
  const reason = `cannot verify branch protection for ${branch}`;
  if (response && isLimited(response)) {
    return unavailable(`the Git host limits requests: ${reason}`);
  }
  return response &&
    (response.status === 401 ||
      canAskAgain(new HostHttpError(response, reason)))
    ? unavailable(`HTTP ${response.status}: ${reason}`)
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
        `the Git host did not answer: cannot verify branch protection for ${branch}`,
        error
      )
    : unknownProtection(branch);
};

/**
 * A branch GET cannot distinguish an absent branch from hidden access.
 * @param {HostResponse} response - Rules applying to new branches
 * @param {string} type - Provider
 * @param {ProtectionTarget} target - Advertised destination
 * @returns {string | null} The first blocking rule, or null.
 */
const blockingRule = ({ body, headers }, type, target) => {
  const { branch } = target;
  if (
    !Array.isArray(body) ||
    body.length >= 100 ||
    headers.get('x-next-page') ||
    headers.get('link')?.includes('rel="next"')
  ) {
    throw unknownProtection(branch);
  }
  if (type === 'github') {
    return githubPushRule(body, target);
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
  })
    ? 'branch protection pattern'
    : null;
};

/**
 * @param {ProtectionTarget} target - Verified push destination
 * @returns {{ type: 'github' | 'gitlab' | 'gitea'; path: string; api: string; rules: string; token: string | null; } | null}
 * Null when no supported host protection probe applies.
 */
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
  const rules = base + creation[type];
  return {
    type,
    path,
    api: exists
      ? `${base}${gitlab ? '/repository' : ''}/branches/${name}`
      : rules,
    rules,
    token: account.kind === 'https' ? account.password : null,
  };
};

/**
 * GitHub's rules endpoint excludes classic protections. Fail closed on
 * partial GraphQL data and syntax outside the supported fnmatch subset.
 * @param {ProtectionTarget} target - Proposed branch
 * @param {string} path - Provider-relative repository
 * @param {FetchLike} fetchFn - Host client
 * @param {string|null} token - Daemon credential
 * @returns {Promise<boolean>}
 * True when a classic protection rule matches the proposed branch.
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
 * @param {HostResponse} response - Classic protections
 * @param {string} branch - Proposed name
 * @returns {boolean}
 * False only when the complete supported rule set contains no match.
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
  return rules.nodes.some((/** @type {{pattern?:unknown}|null} */ node) => {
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
 * @param {HostResponse} response - Branch lookup
 * @returns {Promise<boolean | undefined>}
 * The host's protection flag for the confirmed destination.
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

/** @param {string} branch - Destination
 * @param {string} rule - Protection that prevents publication
 * @param {string} [unverifiedTip] - Matching lease without ownership proof
 * @returns {never} Refuse even for bypass accounts
 */
const refuse = (branch, rule, unverifiedTip) => {
  throw conflict(
    `push refused: host protects the destination branch ${branch} (${rule}). Check the repository branch rules before retrying.`,
    unverifiedTip ? { unverifiedTip } : undefined
  );
};

/** @param {ProtectionTarget} target - Leased job branch
 * @param {HostResponse} response - GitHub branch lookup
 * @returns {Promise<void>} Resolves only for a verified owner.
 */
const verifyOwner = async (target, response) => {
  const { branch, expected, observe } = target;
  const reason = 'cannot verify ownership of the protected branch';
  if (!expected || response.body.commit?.sha !== expected || !observe) {
    return refuse(branch, reason);
  }
  const owned = await observe(branch, expected, undefined, true);
  if (owned !== true) {
    refuse(branch, reason, owned === false ? expected : undefined);
  }
};

/**
 * Verify the exact remote ref even for accounts allowed to bypass protection.
 * @param {ProtectionTarget} target - Verified push destination
 * @param {FetchLike} [fetchFn] - Host client override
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
  const { type, path, token, api, rules } = endpoint;
  /** @param {string} url - Host API endpoint
   * @returns {Promise<HostResponse>} Live branch or rules
   */
  const read = async url => {
    const auth = token
      ? authHeader({ hostType: type, method: target.protection?.method }, token)
      : undefined;

    const result = await hostRequest(fetchFn, url, {
      auth,
      verifyEndpoint: true,
    }).catch(noAnswer(branch));
    return result;
  };
  const response = await read(api);
  let active = response;
  if (exists) {
    const protectedBranch = await existingProtection(target, response);
    if (typeof protectedBranch !== 'boolean') {
      throw unknownProtection(branch);
    }
    if (!protectedBranch) {
      return;
    }
    if (type !== 'github' || !target.expected) {
      refuse(branch, 'protected branch');
    }
    active = await read(rules);
  }
  if (active.status !== 200) {
    throw unknownProtection(branch, active);
  }
  const rule = blockingRule(active, type, target);
  if (rule) {
    refuse(branch, rule);
  }
  if (type === 'github') {
    const classic = await classicProtection(target, path, fetchFn, token);
    if (classic) {
      refuse(branch, 'classic branch protection');
    }
    if (exists) {
      await verifyOwner(target, response);
    }
  }
};
