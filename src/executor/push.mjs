import { conflict } from '#core/errors.mjs';
import { hostRequest } from '#git/http.mjs';
import { parseRemote } from '#git/remote.mjs';
import { assertJobBranch, protectedRefMatcher } from '#services/job-branch.mjs';

/** @import {GitOptions, WorkspaceContext} from './types.d.ts' */

/** The remote may already have changed. Never retry or roll back automatically. */
export class PushSecurityError extends Error {}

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
 * @param {{url:string,ref:string,branchRules:string[],context:Pick<WorkspaceContext,'probe'>}} target - Verified destination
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

/** @returns {Error} Refuse ambiguous answers without including host data. */
const unknownProtection = () =>
  conflict('push refused: cannot verify live branch protection');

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
    throw unknownProtection();
  }
  if (github) {
    return body.length > 0;
  }
  return body.some(rule => {
    if (typeof rule?.name !== 'string' || !rule.name) {
      throw unknownProtection();
    }
    const pattern = String(rule.name)
      .split('*')
      .map(part => RegExp.escape(part))
      .join('.*');
    return new RegExp(`^${pattern}$`).test(branch);
  });
};

/** @typedef {{url:string,branch:string,exists:boolean,protection?:import('#git/types.d.ts').PushProject['protection'],account?:import('#git/types.d.ts').Transport|null}} ProtectionTarget */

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
    throw unknownProtection();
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
  if (response?.status !== 200) {
    throw unknownProtection();
  }
  const { body } = response;
  if (exists && body?.name !== branch) {
    throw unknownProtection();
  }
  const protectedBranch = exists
    ? body.protected
    : creationProtected(response, github, branch);
  if (typeof protectedBranch !== 'boolean') {
    throw unknownProtection();
  }
  if (protectedBranch) {
    throw conflict('push refused: host protects the destination branch');
  }
};
