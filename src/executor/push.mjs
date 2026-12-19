import { conflict } from '#core/errors.mjs';
import { assertJobBranch, isProtectedBranch } from '#services/job-branch.mjs';

/** @import {GitOptions, WorkspaceContext} from './types.d.ts' */

/** The remote may already have changed. Never retry or roll back automatically. */
export class PushSecurityError extends Error {}

const protocol = ['-c', 'protocol.version=2'];

/**
 * @param {string} refs - Git's symbolic and resolved refs
 * @param {string} destination - Full destination ref
 * @param {string[]} rules - Protected branches including the live default
 */
const inspectTips = (refs, destination, rules) => {
  const protectedTips = new Set();
  const protectedRefs = new Set();
  let error = null;
  let expected = '';
  for (const line of refs.split('\n')) {
    const [value, name] = line.split('\t');
    if (
      name === 'HEAD' ||
      (name?.startsWith('refs/heads/') &&
        isProtectedBranch(name.slice('refs/heads/'.length), rules))
    ) {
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
  const tips = inspectTips(refs, destination, rules);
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
    rules,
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
  const { destination, rules, protectedRefs } = before;
  const refs = await before.advertise().catch(() => null);
  const after = inspectTips(refs ?? '', destination, rules);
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
