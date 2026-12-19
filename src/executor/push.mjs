import { matchesGlob } from 'node:path';

import { conflict } from '#core/errors.mjs';
import { hostRequest } from '#git/http.mjs';
import { parseRemote } from '#git/remote.mjs';
import { assertJobBranch, protectedRefMatcher } from '#services/job-branch.mjs';

import { snapshot, verifyProtected } from './protected-refs.mjs';

/** @import {PushCheckpoint} from '#services/types.d.ts' */
/** @import {GitOptions, WorkspaceContext} from './types.d.ts' */

/** The remote may already have changed. Never retry or roll back automatically. */
export class PushSecurityError extends Error {
  /**
   * @param {string} message - Owner alert
   * @param {PushCheckpoint} checkpoint - Pre-push evidence for a manual retry
   */
  constructor(message, checkpoint) {
    super(message);
    this.checkpoint = checkpoint;
  }
}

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
 * @param {{observe?:import('#git/ownership.mjs').Observer,url:string,ref:string,branchRules:string[],context:Pick<WorkspaceContext,'probe'>}} target - Verified destination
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
    context.probe(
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
  const refs = await advertise();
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
    return 'push skipped: destination shares a protected branch commit and may be symbolic';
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
 * @param {import('./protected-refs.mjs').Verification} verification - Bound push transport
 * @param {boolean} accepted - Whether push reported success
 */
export const verifyCreation = async (before, verification, accepted) => {
  const { commit, identity } = verification;
  const { destination, isProtected, protectedRefs } = before;
  const refs = await before.advertise().catch(() => null);
  const after = inspectTips(refs ?? '', destination, isProtected);
  const changed = protectedRefs.symmetricDifference(after.protectedRefs);
  const checkpoint = {
    identity,
    commit,
    branch: destination.slice('refs/heads/'.length),
    ...snapshot(protectedRefs),
  };
  const independent =
    !after.error && !after.protectedTip && after.expected === commit;
  let reason;
  if (!refs) {
    reason = 'cannot verify remote refs';
  } else if (changed.size) {
    if (independent) {
      const safe = await verifyProtected(
        checkpoint,
        after.protectedRefs,
        verification
      ).catch(() => false);
      if (safe) {
        return;
      }
    }
    const names = new Set([...changed].map(line => line.split('\t')[1]));
    reason = `protected refs changed: ${[...names].join(', ')}`;
  } else if (accepted && !independent) {
    reason = 'cannot verify an independent branch at the pushed commit';
  } else {
    return;
  }
  throw new PushSecurityError(
    `SECURITY ALERT: ${reason} after creating ${destination} at ${commit}. Inspect the remote immediately. No rollback attempted.`,
    checkpoint
  );
};

/**
 * @param {string} branch - Unqualified ref
 * @returns {Error} Refuse ambiguous answers without including host data.
 */
const unknownProtection = branch =>
  conflict(`push refused: cannot verify branch protection for ${branch}`);

/**
 * A branch GET cannot distinguish an absent branch from hidden access.
 * @param {import('#git/http.mjs').HostResponse} response - Rules applying to new branches
 * @param {boolean} github - GitHub already filtered by branch
 * @param {string} branch - Unqualified ref
 */
const creationProtected = ({ body, headers }, github, branch) => {
  if (
    !Array.isArray(body) ||
    body.length >= 100 ||
    headers.get('x-next-page') ||
    headers.get('link')?.includes('rel="next"')
  ) {
    throw unknownProtection(branch);
  }
  if (github) {
    return body.length > 0;
  }
  return body.some(rule => {
    if (typeof rule?.name !== 'string' || !rule.name) {
      throw unknownProtection(branch);
    }
    const pattern = String(rule.name)
      .split('*')
      .map(part => RegExp.escape(part))
      .join('.*');
    return new RegExp(`^${pattern}$`).test(branch);
  });
};

/** @typedef {{url:string,branch:string,exists:boolean,observe?:import('#git/ownership.mjs').Observer,protection?:import('#git/types.d.ts').PushProject['protection'],account?:import('#git/types.d.ts').Transport|null}} ProtectionTarget */

/** @param {ProtectionTarget} target - Verified push destination */
const protectionEndpoint = ({ url, branch, exists, protection, account }) => {
  const repo = parseRemote(url);
  if (!repo) {
    return null;
  }
  if (
    !protection?.api ||
    !account ||
    account.host !== repo.host ||
    !['github', 'gitlab'].includes(protection.type) ||
    !repo.path
      .split('/')
      .every(part => /^[-.\w]+$/.test(part) && !['.', '..'].includes(part))
  ) {
    throw unknownProtection(branch);
  }
  const github = protection.type === 'github';
  const base = github
    ? `${protection.api}/repos/${repo.path}`
    : `${protection.api}/projects/${encodeURIComponent(repo.path)}`;
  const name = encodeURIComponent(branch);
  let suffix = github
    ? `/rules/branches/${name}`
    : '/protected_branches?per_page=100';
  if (exists) {
    suffix = `${github ? '' : '/repository'}/branches/${name}`;
  }
  return {
    github,
    api: base + suffix,
    token: account.kind === 'https' ? account.password : null,
  };
};

/**
 * GitHub's rules endpoint excludes classic protections. Fail closed on
 * partial GraphQL data and syntax outside the supported fnmatch subset.
 * @param {ProtectionTarget} target - Proposed branch
 * @param {import('#git/types.d.ts').FetchLike} fetchFn - Host client
 * @param {string|null} token - Daemon credential
 */
const classicProtection = async (
  { url, branch, protection },
  fetchFn,
  token
) => {
  const parts = parseRemote(url)?.path.split('/');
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
  }).catch(() => null);
  return matchesClassic(response, branch);
};

/**
 * @param {import('#git/http.mjs').HostResponse|null} response - Classic protections
 * @param {string} branch - Proposed name
 */
const matchesClassic = (response, branch) => {
  const rules = response?.body?.data?.repository?.branchProtectionRules;
  if (
    response?.status !== 200 ||
    response.body.errors ||
    rules?.pageInfo?.hasNextPage !== false ||
    !Array.isArray(rules.nodes)
  ) {
    throw unknownProtection(branch);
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
 * @param {import('#git/http.mjs').HostResponse|null} response - Branch lookup
 */
const existingProtection = async (target, response) => {
  const { branch } = target;
  if (response?.status === 404) {
    await target.observe?.(branch, null);
  }
  if (response?.status !== 200 || response.body?.name !== branch) {
    throw unknownProtection(branch);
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
 * @param {import('#git/types.d.ts').FetchLike} fetchFn - Host client
 */
export const checkProtection = async (target, fetchFn = fetch) => {
  const { exists, branch } = target;
  const endpoint = protectionEndpoint(target);
  if (!endpoint) {
    return;
  }
  const { github, token, api } = endpoint;
  const response = await hostRequest(fetchFn, api, {
    token,
    verifyEndpoint: true,
  }).catch(() => null);
  let protectedBranch;
  if (exists) {
    protectedBranch = await existingProtection(target, response);
  } else {
    if (response?.status !== 200) {
      throw unknownProtection(branch);
    }
    protectedBranch = creationProtected(response, github, branch);
    if (github && !protectedBranch) {
      protectedBranch = await classicProtection(target, fetchFn, token);
    }
  }
  if (typeof protectedBranch !== 'boolean') {
    throw unknownProtection(branch);
  }
  if (protectedBranch) {
    throw conflict('push refused: host protects the destination branch');
  }
};
