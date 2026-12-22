import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { conflict } from '#core/errors.mjs';
import { git, gitTry } from '#executor/git.mjs';

import { swap } from './swap.mjs';
/** @import {GitOptions} from '#executor/types.d.ts' */

export const unreviewedParents =
  'Keeping both parents would add commits outside the reviewed range to the target';

/**
 * Rejects unsigned commits and incomplete revision listings.
 * @param {GitOptions & {cwd:string}} options - Private repo
 * @param {string} range - Entire incoming range
 * @param {string|null|undefined} publicKey - SSH signer
 */
export const verifyRange = async (options, range, publicKey) => {
  const config = [];
  if (publicKey?.startsWith('ssh-')) {
    const file = join(options.cwd, 'allowed');
    await writeFile(file, `vespiary ${publicKey}\n`);
    config.push('-c', `gpg.ssh.allowedSignersFile=${file}`);
  }
  const commits = await git(['rev-list', range], options);
  const count = await git(['rev-list', '--count', range], options);
  if (Number(count) !== commits.trim().split('\n').length) {
    throw conflict('Incomplete revision list');
  }
  for (const sha of commits.trim().split('\n')) {
    const valid = await gitTry([...config, 'verify-commit', sha], options);
    if (valid === null) {
      throw conflict(`Unsigned or unverifiable commit ${sha}`);
    }
  }
};

/**
 * Fetches two exact refs into a fresh private repository. Only the pinned
 * object ID can reach receive-pack.
 * @param {GitOptions & {cwd:string}} options - Private directory and transport
 * @param {{source:string,base:string,branch:string,head:string,expected:string,method?:string,reviewed?:string,reviewedBase?:string,verify:boolean,publicKey?:string|null,transport?:import("./types.d.ts").Transport|null}} target - Approved refs
 * @param {()=>Promise<void>} authorize - Last check before push
 * @returns Swap result or null if a ref changed before the attempt
 */
export const fastForward = async (options, target, authorize) => {
  const { source, base, branch, head, expected } = target;
  if (!/^[a-f0-9]{40}$/.test(head)) {
    throw conflict('Invalid commit');
  }
  const ref = `refs/heads/${base}`;
  const topic = `refs/heads/${branch}`;
  await git(['init', '--bare', '--quiet'], options);
  await git(['check-ref-format', ref], options);
  await git(['check-ref-format', topic], options);
  const advertised = await git(
    ['ls-remote', '--refs', '--', source, topic],
    options
  );
  if (advertised.trim() !== `${head}\t${topic}`) {
    return null;
  }
  await git(
    [
      'fetch',
      '--no-tags',
      '--',
      source,
      `${ref}:refs/heads/base`,
      `${topic}:refs/heads/topic`,
    ],
    options
  );
  const old = await git(['rev-parse', 'refs/heads/base'], options);
  const pushed = await git(['rev-parse', 'refs/heads/topic'], options);
  if (old.trim() !== expected || pushed.trim() !== head) {
    return null;
  }
  await checkParents(options, target);
  if (old.trim() === head) {
    throw conflict('Job head changed or already landed');
  }
  if (target.verify) {
    await verifyRange(options, `${old.trim()}..${head}`, target.publicKey);
  }
  const refs = await git(
    ['ls-remote', '--refs', '--', source, ref, topic],
    options
  );
  const lines = refs.trim().split('\n');
  if (!lines.includes(`${expected}\t${ref}`)) {
    return null;
  }
  if (!lines.includes(`${head}\t${topic}`)) {
    return null;
  }
  await authorize();
  try {
    const result = await swap(options, target);
    return result;
  } catch {
    return { status: 'exit unavailable', refused: false, confirmed: false };
  }
};
/** @param {GitOptions} options - Private repository
 * @param {{expected:string,head:string,method?:string,reviewed?:string,reviewedBase?:string}} target - Approved history */
async function checkParents(
  options,
  { expected, head, method, reviewed, reviewedBase }
) {
  if (method === 'direct') {
    if (reviewed !== head) {
      throw conflict('Reviewed head changed');
    }
    if (!reviewedBase) {
      throw conflict('Missing reviewed range');
    }
    await git(['merge-base', '--is-ancestor', reviewedBase, expected], options);
    await git(['merge-base', '--is-ancestor', expected, head], options);
    return;
  }
  const parents = await git(['show', '-s', '--format=%P', head], options);
  if (method === 'rebase') {
    const mergeBase = await git(['merge-base', expected, head], options);
    const merges = await git(
      ['rev-list', '--merges', `${expected}..${head}`],
      options
    );
    if (mergeBase.trim() !== expected || merges.trim()) {
      throw conflict('Expected a linear range on the tested base');
    }
  } else if (method === 'keep') {
    if (parents.trim() !== `${expected} ${reviewed}`) {
      throw conflict('Expected the tested base and reviewed head as parents');
    }
    if (reviewedBase) {
      const landed = await gitTry(
        ['merge-base', '--is-ancestor', reviewedBase, expected],
        options
      );
      if (landed === null) {
        throw conflict(unreviewedParents);
      }
    }
  } else if (parents.trim() !== expected) {
    throw conflict('Expected exactly one commit on the tested base');
  }
}
