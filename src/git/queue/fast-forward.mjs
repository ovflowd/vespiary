import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { conflict } from '#core/errors.mjs';
import { git, gitTry } from '#executor/git.mjs';

import { swap } from '../swap.mjs';
import { forPerson } from './failure-cause.mjs';
import { assertParts } from './reviewed-range.mjs';

/** @import { Transport } from '../types.d.ts' */
/** @import {GitOptions} from '#executor/types.d.ts' */
/** @import {Candidate} from './reviewed-range.mjs' */
/** @import {Names} from '../commit-names.mjs' */
/** @typedef {{names?:Names,source:string,base:string,branch:string,head:string,expected:string,method?:string,reviewed?:string,reviewedBase?:string,repaired?:string[],parts?:Candidate[],verify:boolean,publicKey?:string|null,transport?:Transport|null}} Target */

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
      throw forPerson(`Unsigned or unverifiable commit ${sha}`);
    }
  }
};

/**
 * Fetches two exact refs into a fresh private repository. Only the pinned
 * object ID can reach receive-pack.
 * @param {GitOptions & {cwd:string}} options - Private directory and transport
 * @param {Target} target - Approved refs
 * @param {()=>Promise<void>} authorize - Last check before push
 * @returns {Promise<{ status: string; refused: boolean; confirmed: boolean; } | null>} Swap result or null if a ref changed before the attempt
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
  await verifyTarget(options, target);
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

/** @param {GitOptions & {cwd:string}} options - Private repository
 * @param {Target} target - Fetched refs */
async function verifyTarget(options, target) {
  const { source, head, expected, parts = [target] } = target;
  await assertParts(options, source, target, parts);
  if (target.verify) {
    await verifyRange(options, `${expected}..${head}`, target.publicKey);
  }
}
