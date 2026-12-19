import { createHash } from 'node:crypto';

import { gitTry } from './git.mjs';

/** @import { AuditService, PushCheckpoint } from '#services/types.d.ts' */
/** @import { GitOptions } from './types.d.ts' */

const main = 'refs/heads/main';

/**
 * Separate only a direct main and its matching HEAD resolution. The symbolic
 * target and every other protected line stay in the fingerprint.
 * @param {Set<string>} refs - Protected advertisement
 */
export const snapshot = refs => {
  const lines = [...refs].toSorted();
  const heads = lines.filter(line => line.endsWith('\tHEAD'));
  const tips = lines.filter(line => line.endsWith(`\t${main}`));
  const oid = tips[0]?.split('\t')[0];
  const paired =
    tips.length === 1 &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid) &&
    heads.length === 2 &&
    refs.has(`ref: ${main}\tHEAD`) &&
    refs.has(`${oid}\tHEAD`);
  const fixed = paired
    ? lines.filter(line => line !== tips[0] && line !== `${oid}\tHEAD`)
    : lines;
  return {
    main: paired ? oid : null,
    digest: createHash('sha256').update(JSON.stringify(fixed)).digest('hex'),
  };
};

/** @typedef {{url:string,options:GitOptions,args:string[],commit:string,audit?:AuditService,id:string,identity:string}} Verification */

/**
 * Fetch the named ref into the private bare repository. An object in the
 * worktree alone cannot vouch for the host's current tip.
 * @param {Verification} verification - Bound push transport
 * @param {string} old - Previous main
 * @param {string} tip - Advertised main
 */
const independentAdvance = async ({ url, options, args, commit }, old, tip) => {
  const ref = 'refs/vespiary/verified-main';
  const fetched = await gitTry(
    [
      ...args,
      'fetch',
      '--no-tags',
      '--no-recurse-submodules',
      '--no-write-fetch-head',
      '--filter=blob:none',
      '--',
      url,
      `${main}:${ref}`,
    ],
    options
  );
  if (fetched === null) {
    return false;
  }
  const confirmed = await gitTry(
    [...args, 'rev-parse', '--verify', ref],
    options
  );
  if (confirmed?.trim() !== tip) {
    return false;
  }
  const ancestor = await gitTry(
    [...args, 'merge-base', '--is-ancestor', old, tip],
    options
  );
  if (ancestor === null) {
    return false;
  }
  // Reject a landing that introduces any of the job's own history, even
  // if another commit has already landed on top of it.
  const bases = await gitTry(
    [...args, 'merge-base', '--all', commit, tip],
    options
  );
  if (!bases?.trim()) {
    return false;
  }
  const shared = await gitTry(
    [
      ...args,
      'rev-list',
      '--max-count=1',
      ...bases.trim().split('\n'),
      `^${old}`,
    ],
    options
  );
  return shared === '';
};

/**
 * @param {Pick<PushCheckpoint,'main'|'digest'>} before - Original protected refs
 * @param {Set<string>} refs - Fresh remote advertisement
 * @param {Verification} verification - Bound push transport
 */
export const verifyProtected = async (before, refs, verification) => {
  const after = snapshot(refs);
  if (after.digest !== before.digest) {
    return false;
  }
  if (before.main === after.main) {
    return true;
  }
  if (!before.main || !after.main || after.main === verification.commit) {
    return false;
  }
  const verified = await independentAdvance(
    verification,
    before.main,
    after.main
  );
  if (!verified) {
    return false;
  }
  await verification.audit?.record({
    actor: `job:${verification.id}`,
    via: 'executor',
    action: 'git.protected-fast-forward',
    target: verification.id,
    data: { ref: main, from: before.main, to: after.main },
  });
  return true;
};
